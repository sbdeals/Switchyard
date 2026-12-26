import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readBuilderSelection, rememberBuilderFailure, withBuilderLock, writeBuilderSelection } from "./builder-selection-store";

vi.mock("server-only", () => ({}));
let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "switchyard-builders-"));
  vi.stubEnv("SWITCHYARD_BUILDER_STATE_DIR", directory);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { force: true, recursive: true });
});

it("persists choices atomically without interpreting service IDs as paths", async () => {
  const choice = { mode: "chosen" as const, buildType: "nixpacks" as const };
  await writeBuilderSelection("../../app", choice);
  expect(await readBuilderSelection("../../app")).toEqual(choice);
  expect(await readBuilderSelection("different-app")).toBeUndefined();
  const files = await readdir(directory);
  expect(files).toHaveLength(1);
  expect(files[0]).toMatch(/^[a-f0-9]{64}\.json$/);
  expect(JSON.parse(await readFile(join(directory, files[0]), "utf8"))).toEqual(choice);
});

it("scopes records to the Dokploy installation", async () => {
  vi.stubEnv("DOKPLOY_URL", "http://first.invalid");
  await writeBuilderSelection("app", { mode: "chosen", buildType: "nixpacks" });
  vi.stubEnv("DOKPLOY_URL", "http://second.invalid");
  expect(await readBuilderSelection("app")).toBeUndefined();
});

it("uses the existing persistent dashboard data directory by default", async () => {
  vi.stubEnv("SWITCHYARD_BUILDER_STATE_DIR", "");
  vi.stubEnv("SWITCHYARD_AGENT_KEY_FILE", join(directory, "agent-key.json"));
  await writeBuilderSelection("app", { mode: "chosen", buildType: "nixpacks" });
  expect(await readdir(directory)).toEqual(["builders"]);
  expect(await readBuilderSelection("app")).toEqual({ mode: "chosen", buildType: "nixpacks" });
});

it("lets another process's durable choice override a transient auto failure", async () => {
  await writeBuilderSelection("app", { mode: "auto", buildType: "nixpacks" });
  rememberBuilderFailure("app", { mode: "auto", buildType: "nixpacks", status: "failed" });
  const choice = { mode: "chosen", buildType: "nixpacks" };
  const [file] = await readdir(directory);
  await writeFile(join(directory, file), JSON.stringify(choice));
  expect(await readBuilderSelection("app")).toEqual(choice);
});

it("serializes a choice after in-flight detection and releases failed locks", async () => {
  const order: string[] = [];
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  const auto = withBuilderLock("app", async () => { order.push("detect"); await gate; order.push("auto"); });
  const chosen = withBuilderLock("app", async () => { order.push("chosen"); });
  await Promise.resolve();
  finish();
  await Promise.all([auto, chosen]);
  expect(order).toEqual(["detect", "auto", "chosen"]);
  await expect(withBuilderLock("app", async () => { throw new Error("failed"); })).rejects.toThrow();
  await expect(withBuilderLock("app", async () => "released")).resolves.toBe("released");
});
