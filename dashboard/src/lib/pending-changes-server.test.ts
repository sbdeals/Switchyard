import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readPendingChanges, withChangeTime, withPendingChangeTracking } from "./pending-changes-server";

vi.mock("server-only", () => ({}));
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
  Reflect.deleteProperty(globalThis, "__switchyardOtherChangeAt");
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

  it("serializes simultaneous mutations to the same service", async () => {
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
    const second = withPendingChangeTracking("application", "app", async () => detail, async () => {
      order.push("second"); vi.setSystemTime(300); detail = { env: "A=two\nB=two" };
    });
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
    ["cut off", (text: string) => text.slice(0, 80)],
    ["not a record", () => "[]"],
    ["written by a newer version", (text: string) => JSON.stringify({ ...JSON.parse(text), version: 99 })],
  ])("starts a new record when the file is %s", async (_, damage) => {
    await readPendingChanges("application", "app", { env: "A=one" });
    const file = path.join(directory, (await readdir(directory))[0]);
    await writeFile(file, damage(await readFile(file, "utf8")));
    expect((await readPendingChanges("application", "app", { env: "A=two" })).count).toBe(0);

    await writeFile(file, damage(await readFile(file, "utf8")));
    let detail = { env: "A=two" };
    vi.setSystemTime(200);
    expect(await withPendingChangeTracking("application", "app", async () => detail, async () => {
      detail = { env: "A=three" };
      return "saved";
    })).toBe("saved");
    expect((await readPendingChanges("application", "app", detail)).count).toBe(1);
  });

  it("keeps reading and saving when records cannot be written, and logs that once", async () => {
    await writeFile(path.join(directory, "file"), "not a directory");
    const blocked = path.join(directory, "file", "records");
    vi.stubEnv("SWITCHYARD_PENDING_CHANGES_DIR", blocked);
    const log = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const mutate = vi.fn(async () => "saved");
    const detail = { env: "PRIVATE_NAME=secret-value" };

    expect(await withPendingChangeTracking("application", "private-service-id", async () => detail, mutate)).toBe("saved");
    expect(mutate).toHaveBeenCalledOnce();
    expect((await readPendingChanges("application", "private-service-id", detail)).count).toBe(0);
    expect(log.mock.calls).toEqual([["[pending changes] could not save a record:", "ENOTDIR"]]);

    vi.stubEnv("SWITCHYARD_PENDING_CHANGES_DIR", directory);
    await readPendingChanges("application", "private-service-id", detail);
    vi.stubEnv("SWITCHYARD_PENDING_CHANGES_DIR", blocked);
    await readPendingChanges("application", "private-service-id", detail);
    expect(log).toHaveBeenCalledTimes(2);
    log.mockRestore();
  });

  it("counts a change made elsewhere as deployed when a deployment started since the last read", async () => {
    await readPendingChanges("application", "app", { env: "A=one" }, 90);
    vi.setSystemTime(700);
    const deployments = [{ status: "done", createdAt: new Date(400).toISOString(), startedAt: new Date(400).toISOString() }];
    expect((await readPendingChanges("application", "app", { env: "A=two", deployments }, 690)).count).toBe(0);
    vi.setSystemTime(1000);
    expect((await readPendingChanges("application", "app", { env: "A=three", deployments }, 990)).count).toBe(1);
  });

  it("counts a change as deployed when the deployment started while Dokploy's answer was on its way", async () => {
    await readPendingChanges("application", "app", { env: "A=one" }, 90);
    vi.setSystemTime(450);
    await readPendingChanges("application", "app", { env: "A=one\nPORT=3000" }, 390);
    vi.setSystemTime(700);
    const deployments = [{ status: "done", createdAt: new Date(400).toISOString(), startedAt: new Date(420).toISOString() }];
    expect((await readPendingChanges("application", "app", { env: "A=one\nPORT=3000", deployments }, 690)).count).toBe(0);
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

  it.each([
    ["before it", 400, 720], ["while it was running", 705, 720], ["before it, read while it was running", 400, 706],
  ])("keeps a removed port when a deployment had started %s", async (_, started, read) => {
    const at = (time: number, status: string) => ({ status, createdAt: new Date(time).toISOString(), startedAt: new Date(time).toISOString() });
    const [earlier, deployment] = [at(10, "done"), at(started, "running")];
    const ports = [{ portId: "p", publishedPort: 8080, targetPort: 80 }];
    await readPendingChanges("application", "app", { ports, deployments: [earlier] }, 90);
    const look = async () => (await readPendingChanges("application", "app", { ports: [], deployments: [earlier, deployment] }, Date.now())).count;
    vi.setSystemTime(700);
    await withChangeTime(async () => {
      vi.setSystemTime(706);
      if (read === 706) expect(await look()).toBe(1);
      vi.setSystemTime(710);
    });
    vi.setSystemTime(720);
    expect(await look()).toBe(1);
    vi.setSystemTime(900);
    deployment.status = "done";
    expect(await look()).toBe(1);
  });

  it("reports a stored change as saved when the settings cannot be read afterwards", async () => {
    const read = vi.fn().mockResolvedValueOnce({ env: "A=one" }).mockRejectedValueOnce(new Error("Dokploy is busy"));
    expect(await withPendingChangeTracking("application", "app", read, async () => "saved")).toBe("saved");
    vi.setSystemTime(200);
    expect((await readPendingChanges("application", "app", { env: "A=two" })).count).toBe(1);
  });
});
