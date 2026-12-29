import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resumeAgent } from "./resume";

const state = vi.hoisted(() => ({
  exists: false, trouble: false, on: false, greeted: false, boot: vi.fn(), open: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("node:fs", async original => ({
  ...await original<typeof import("node:fs")>(),
  existsSync: (name: string) => name === "test.db" && state.exists,
}));
vi.mock("./db", () => ({
  dbFile: () => "test.db", notesTrouble: () => { state.open(); return state.trouble ? "damaged" : null; },
}));
vi.mock("./settings", () => ({ getSettings: () => state }));
vi.mock("./boot", () => ({ boot: state.boot }));

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_RECOVERY", "");
  vi.clearAllMocks();
  Object.assign(state, { exists: true, trouble: false, on: false, greeted: false });
});
afterEach(() => { vi.unstubAllEnvs(); });

it("respects recovery mode even on a configured server", async () => {
  vi.stubEnv("SWITCHYARD_RECOVERY", "1");
  state.on = true;
  await resumeAgent();
  expect(state.open).not.toHaveBeenCalled();
  expect(state.boot).not.toHaveBeenCalled();
});

it("leaves an existing public installation alone until the owner starts Agent", async () => {
  state.exists = false;
  await resumeAgent();
  expect(state.open).not.toHaveBeenCalled();
  state.exists = true;
  await resumeAgent();
  expect(state.boot).not.toHaveBeenCalled();
});

it.each([[true, false], [false, true], [true, true]])("resumes configured services with on=%s and greeted=%s", async (on, greeted) => {
  Object.assign(state, { on, greeted });
  await resumeAgent();
  expect(state.boot).toHaveBeenCalledOnce();
});

it("leaves the workspace available if the Agent database is damaged", async () => {
  Object.assign(state, { on: true, trouble: true });
  await resumeAgent();
  expect(state.boot).not.toHaveBeenCalled();
});
