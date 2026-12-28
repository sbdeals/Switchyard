import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";

const { loadWorkspace, start } = vi.hoisted(() => ({ loadWorkspace: vi.fn(async () => ({ projects: [], services: [] })), start: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("../collector", () => ({ ensureCollector: vi.fn() }));
vi.mock("./starters", () => ({ STARTERS: { copies: start } }));
vi.mock("../dokploy", async (original) => ({
  ...await original<typeof import("../dokploy")>(),
  loadWorkspace, hasSystemCredentials: () => false, withSystemSession: (work: () => unknown) => work(),
}));

import type { DokployChange } from "../dokploy";
import { systemWorkspace } from "../gateway/workspace";
import { listActivity } from "./activity";
import { boot } from "./boot";
import { closeDb } from "./db";

beforeEach(() => { process.env.SWITCHYARD_DB = ":memory:"; });

it("waits for its own notes: as soon as they are good, everything begins that needs them, such as the nightly copy", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "switchyard-boot-"));
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    process.env.SWITCHYARD_DB = path.join(folder, "switchyard.db");
    writeFileSync(process.env.SWITCHYARD_DB, "not a database".repeat(400));
    boot();
    await vi.advanceTimersByTimeAsync(65_000);
    expect(start).not.toHaveBeenCalled();
    rmSync(process.env.SWITCHYARD_DB);
    await vi.advanceTimersByTimeAsync(65_000);
    expect(start).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    closeDb();
    process.env.SWITCHYARD_DB = ":memory:";
    rmSync(folder, { recursive: true, force: true });
  }
});

it("doesn't go on with the apps as they were before the owner changed one", async () => {
  boot();
  await systemWorkspace();
  await systemWorkspace();
  expect(loadWorkspace).toHaveBeenCalledTimes(1);

  // A new password, for example: from now on it is another word that has to be hidden.
  const { __switchyardOnChange: tell } = globalThis as unknown as { __switchyardOnChange: (change: DokployChange) => void };
  tell({ path: "application.saveEnvironment", body: { applicationId: "app1" }, answer: true, ms: 12 });
  await systemWorkspace();
  expect(loadWorkspace).toHaveBeenCalledTimes(2);
  expect(listActivity({ limit: 5 })).toHaveLength(1);
});
