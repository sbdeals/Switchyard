import { mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noteMountsInUse, readPendingChanges, withPendingChangeTracking } from "./pending-changes-server";

vi.mock("server-only", () => ({}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, readFile: vi.fn(fs.readFile), rename: vi.fn(fs.rename) };
});
const mocks = vi.hoisted(() => ({ redirect: new Error("NEXT_REDIRECT") }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: (error: unknown) => { if (error === mocks.redirect) throw error; },
}));
let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(process.cwd(), ".pending-changes-test-"));
  vi.stubEnv("SWITCHYARD_PENDING_CHANGES_DIR", directory);
  vi.stubEnv("DOKPLOY_URL", "http://dokploy.test:3000");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(100);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

describe("durable pending changes", () => {
  it("persists across module reloads without storing IDs, env names, values or host credentials", async () => {
    await readPendingChanges("application", "private-service-id", { env: "PRIVATE_NAME=old-value" });
    vi.setSystemTime(200);
    const saved = await readPendingChanges("application", "private-service-id", { env: "PRIVATE_NAME=secret-value" });
    expect(saved.count).toBe(1);
    vi.resetModules();
    const reloaded = await import("./pending-changes-server");
    expect(await reloaded.readPendingChanges("application", "private-service-id", { env: "PRIVATE_NAME=secret-value" })).toEqual(saved);
    const [file] = await readdir(directory);
    expect(file).toMatch(/^pending-[a-f0-9]{64}\.json$/);
    const contents = await readFile(path.join(directory, file), "utf8");
    for (const privateText of ["PRIVATE_NAME", "secret-value", "old-value", "private-service-id", "dokploy.test"]) {
      expect(contents).not.toContain(privateText);
      expect(file).not.toContain(privateText);
    }
    expect((await stat(path.join(directory, file))).mode & 0o777).toBe(0o600);
  });

  it("tracks a first save before any workspace read, returns its result and recognizes no-ops/reverts", async () => {
    let detail = { env: "A=one" };
    const read = async () => detail;
    const mutate = async () => { vi.setSystemTime(200); detail = { env: "A=two" }; return "saved"; };
    expect(await withPendingChangeTracking("application", "app", read, mutate)).toBe("saved");
    expect((await readPendingChanges("application", "app", detail)).count).toBe(1);
    await withPendingChangeTracking("application", "app", read, async () => undefined);
    expect((await readPendingChanges("application", "app", detail)).count).toBe(1);
    await withPendingChangeTracking("application", "app", read, async () => { detail = { env: "A=one" }; });
    expect((await readPendingChanges("application", "app", detail)).count).toBe(0);
  });

  it("knows a mount that was put into the running app, also if it hears of the app for the first time", async () => {
    const detail = { env: "A=one", mounts: [{ mountId: "m1", volumeName: "files" }] };
    await noteMountsInUse("application", "new", detail, ["m1"]);
    await readPendingChanges("application", "app", { env: "A=zero", mounts: [] });
    vi.setSystemTime(200);
    await noteMountsInUse("application", "app", detail, ["m1"]);
    expect((await readPendingChanges("application", "new", detail)).count).toBe(0);
    expect((await readPendingChanges("application", "app", detail)).count).toBe(1);
  });

  it("keeps the old baseline when mutation fails, without inventing a successful change", async () => {
    const detail = { env: "A=one" };
    const failure = new Error("mutation failed");
    await expect(withPendingChangeTracking("application", "app", async () => detail, async () => { throw failure; })).rejects.toBe(failure);
    expect((await readPendingChanges("application", "app", detail)).count).toBe(0);
  });

  it("redacts backend read errors while preserving session redirects", async () => {
    const mutate = vi.fn(async () => undefined);
    await expect(withPendingChangeTracking("application", "app", async () => { throw new Error("env=private-backend-secret"); }, mutate))
      .rejects.toThrow("Could not read deployment settings. Check your session and service access.");
    expect(mutate).not.toHaveBeenCalled();
    await expect(withPendingChangeTracking("application", "app", async () => { throw mocks.redirect; }, mutate))
      .rejects.toBe(mocks.redirect);
    expect(mutate).not.toHaveBeenCalled();
  });

  it("serializes simultaneous agent and workspace mutations to the same service", async () => {
    let detail = { env: "A=one\nB=one" };
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const firstEntered = new Promise<void>((resolve) => { entered = resolve; });
    const order: string[] = [];
    const first = withPendingChangeTracking("application", "app", async () => detail, async () => {
      order.push("first"); entered(); await held; vi.setSystemTime(200); detail = { env: "A=two\nB=one" };
    });
    await firstEntered;
    vi.resetModules();
    const workspace = await import("@/lib/pending-changes-server");
    const reads = vi.mocked(readFile).mock.calls.length;
    const second = workspace.withPendingChangeTracking("application", "app", async () => detail, async () => {
      order.push("second"); vi.setSystemTime(300); detail = { env: "A=two\nB=two" };
    });
    // An independent lock would already have started reading the stale baseline.
    await Promise.resolve();
    expect(readFile).toHaveBeenCalledTimes(reads);
    expect(order).toEqual(["first"]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["first", "second"]);
    expect((await readPendingChanges("application", "app", detail)).count).toBe(2);
  });

  it("ignores a stale workspace response fetched before the latest mutation", async () => {
    const initial = { env: "A=one" };
    await readPendingChanges("application", "app", initial);
    vi.setSystemTime(200);
    const changed = await readPendingChanges("application", "app", { env: "A=two" });
    vi.setSystemTime(300);
    expect(await readPendingChanges("application", "app", initial, 150)).toEqual(changed);
    expect((await readPendingChanges("application", "app", { env: "A=two" }, 250)).count).toBe(1);
  });

  it("isolates identical service IDs across service types and Dokploy hosts", async () => {
    await readPendingChanges("application", "same-id", { env: "A=one" });
    expect((await readPendingChanges("application", "same-id", { env: "A=two" })).count).toBe(1);
    expect((await readPendingChanges("compose", "same-id", { env: "A=two" })).count).toBe(0);
    vi.stubEnv("DOKPLOY_URL", "http://another-dokploy.test:3000");
    expect((await readPendingChanges("application", "same-id", { env: "A=two" })).count).toBe(0);
    expect(await readdir(directory)).toHaveLength(3);
  });

  it.each([
    ["empty", () => ""],
    ["invalid JSON", () => "private-corrupted-secret"],
    ["cut off", (text: string) => text.slice(0, 80)],
    ["not a record", () => "[]"],
    ["missing its baseline fields", (text: string) => JSON.stringify({ ...JSON.parse(text), baseline: {} })],
    ["written by a newer version", (text: string) => JSON.stringify({ ...JSON.parse(text), version: 99 })],
  ] as const)("fails before mutation and preserves the file when it is %s", async (_, damage) => {
    const detail = { env: "A=one" };
    await readPendingChanges("application", "app", detail);
    const file = path.join(directory, (await readdir(directory))[0]);
    const damaged = damage(await readFile(file, "utf8"));
    await writeFile(file, damaged);
    const mutate = vi.fn(async () => undefined);
    const message = "Could not record deployment changes. Check dashboard data storage and try again.";
    await expect(withPendingChangeTracking("application", "app", async () => detail, mutate))
      .rejects.toMatchObject({ message });
    expect(mutate).not.toHaveBeenCalled();
    await expect(readPendingChanges("application", "app", detail)).rejects.toMatchObject({ message });
    expect(await readFile(file, "utf8")).toBe(damaged);
  });

  it("fails before mutation when the configured storage path cannot be written", async () => {
    const file = path.join(directory, "private-path-sentinel");
    await writeFile(file, "not a directory");
    vi.stubEnv("SWITCHYARD_PENDING_CHANGES_DIR", file);
    const mutate = vi.fn(async () => undefined);
    await expect(withPendingChangeTracking("application", "app", async () => ({ env: "A=one" }), mutate))
      .rejects.toThrow("Could not record deployment changes.");
    expect(mutate).not.toHaveBeenCalled();
    await expect(readPendingChanges("application", "app", { env: "A=two" })).rejects.not.toThrow("private-path-sentinel");
  });

  it("checks storage before mutation even for an unchanged baseline and preserves it after a failed write", async () => {
    const original = { env: "A=one" };
    const changed = { env: "A=two" };
    await readPendingChanges("application", "app", original);
    const mutate = vi.fn(async () => undefined);
    const full = new Error("private-path-sentinel");
    vi.mocked(rename).mockRejectedValueOnce(full).mockRejectedValueOnce(full);
    await expect(withPendingChangeTracking("application", "app", async () => original, mutate))
      .rejects.toThrow("Could not record deployment changes.");
    expect(mutate).not.toHaveBeenCalled();
    await expect(readPendingChanges("application", "app", changed)).rejects.toThrow("Could not record deployment changes.");
    expect(await readdir(directory)).toHaveLength(1);
    expect(await readPendingChanges("application", "app", changed)).toMatchObject({ count: 1 });
  });

  it("keeps an external change first seen after deployment until a later successful deployment", async () => {
    await readPendingChanges("application", "app", { env: "A=one" }, 90);
    vi.setSystemTime(700);
    const deployments = [{ status: "done", createdAt: new Date(400).toISOString(), startedAt: new Date(400).toISOString() }];
    const changed = { env: "A=two", deployments };
    expect((await readPendingChanges("application", "app", changed, 690)).count).toBe(1);
    vi.setSystemTime(1000);
    deployments.push({ status: "done", createdAt: new Date(800).toISOString(), startedAt: new Date(850).toISOString() });
    expect((await readPendingChanges("application", "app", changed, 990)).count).toBe(0);
  });

  it("keeps an edit when the deployment started before the settings response arrived", async () => {
    await readPendingChanges("application", "app", { env: "A=one" }, 90);
    vi.setSystemTime(450);
    await readPendingChanges("application", "app", { env: "A=one\nPORT=3000" }, 390);
    vi.setSystemTime(700);
    const deployments = [{ status: "done", createdAt: new Date(400).toISOString(), startedAt: new Date(420).toISOString() }];
    expect((await readPendingChanges("application", "app", { env: "A=one\nPORT=3000", deployments }, 690)).count).toBe(1);
  });

  it.each([400, 705])("keeps an edit saved during a deployment that started at %i and that no workspace read had seen", async (started) => {
    await readPendingChanges("application", "app", { env: "A=one" }, 90);
    const deployment = { status: "running", createdAt: new Date(started).toISOString(), startedAt: new Date(started).toISOString() };
    let detail: Record<string, unknown> = { env: "A=one", deployments: started < 700 ? [deployment] : [] };
    vi.setSystemTime(700);
    await withPendingChangeTracking("application", "app", async () => detail, async () => {
      vi.setSystemTime(710);
      detail = { env: "A=two", deployments: [deployment] };
    });
    vi.setSystemTime(900);
    deployment.status = "done";
    expect((await readPendingChanges("application", "app", detail, 890)).count).toBe(1);
  });

  it("keeps a removed port first observed during a running deployment", async () => {
    const at = (time: number, status: string) => ({ status, createdAt: new Date(time).toISOString(), startedAt: new Date(time).toISOString() });
    const [earlier, deployment] = [at(10, "done"), at(400, "running")];
    const ports = [{ portId: "p", publishedPort: 8080, targetPort: 80 }];
    await readPendingChanges("application", "app", { ports, deployments: [earlier] }, 90);
    const look = async () => (await readPendingChanges("application", "app", { ports: [], deployments: [earlier, deployment] }, Date.now())).count;
    vi.setSystemTime(700);
    expect(await look()).toBe(1);
    vi.setSystemTime(900);
    deployment.status = "done";
    expect(await look()).toBe(1);
  });

  it.each(["read", "write"])("reports when tracking fails on the %s after a successful save", async (failure) => {
    const read = vi.fn().mockResolvedValueOnce({ env: "A=one" });
    const error = new Error("private-backend-secret");
    if (failure === "read") read.mockRejectedValueOnce(error);
    else read.mockResolvedValueOnce({ env: "A=two" });
    const mutate = vi.fn(async () => {
      if (failure === "write") vi.mocked(rename).mockRejectedValueOnce(error);
    });
    await expect(withPendingChangeTracking("application", "app", read, mutate))
      .rejects.toThrow("Settings were saved, but pending changes could not be verified.");
    expect(mutate).toHaveBeenCalledOnce();
    vi.setSystemTime(200);
    expect((await readPendingChanges("application", "app", { env: "A=two" })).count).toBe(1);
  });
});
