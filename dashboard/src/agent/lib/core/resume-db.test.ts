import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeDb, dbFile } from "./db";
import { changeSettings } from "./settings";
import { resumeAgent } from "./resume";

const boot = vi.hoisted(() => vi.fn());
vi.mock("server-only", () => ({}));
vi.mock("./boot", () => ({ boot }));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "switchyard-resume-"));
  vi.stubEnv("SWITCHYARD_DB", join(dir, "switchyard.db"));
  vi.stubEnv("SWITCHYARD_RECOVERY", "0");
  boot.mockClear();
});
afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("leaves an existing workspace alone until the owner wakes Agent", async () => {
  await resumeAgent();
  expect(existsSync(dbFile())).toBe(false);
  changeSettings("assistant", { name: "Friday" });
  await resumeAgent();
  expect(boot).not.toHaveBeenCalled();
});

it.each([{ on: true, greeted: false }, { on: false, greeted: true }])(
  "resumes services after activation except during recovery %o", async (settings) => {
    changeSettings("assistant", settings);
    closeDb();
    vi.stubEnv("SWITCHYARD_RECOVERY", "1");
    await resumeAgent();
    expect(boot).not.toHaveBeenCalled();
    vi.stubEnv("SWITCHYARD_RECOVERY", "0");
    await resumeAgent();
    expect(boot).toHaveBeenCalledTimes(1);
  },
);
