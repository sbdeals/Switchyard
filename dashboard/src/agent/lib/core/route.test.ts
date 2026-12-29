import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("./owner", () => ({ ownerOrRefusal: async () => ({ email: "ada@example.test", name: "Ada", role: "owner" }), personOrRefusal: async () => null }));

import { reasonOf } from "./activity";
import { closeDb, db, run } from "./db";
import { jobEnd, startJob } from "./jobs";
import { answer, forOwner, Refusal } from "./route";

const FULL = "The disk of this computer is full. Make room, then try again.";
const save = () => run("INSERT INTO settings (key, value, updated_at) VALUES ('a', ?, 1)", "x".repeat(200_000));
const ask = async (work: () => unknown) => {
  const response = await forOwner(new Request("http://switchyard.test/api/settings", { method: "POST" }), () => answer({ ok: work() }));
  return { status: response.status, ...(await response.json()) as { error?: string } };
};

beforeEach(() => { vi.stubEnv("SWITCHYARD_DB", ":memory:"); vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { closeDb(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("when something doesn't work", () => {
  it("says that the disk is full, whoever noticed it", async () => {
    db().exec("PRAGMA max_page_count = 60");
    expect(await ask(save)).toEqual({ status: 507, error: FULL });
    for (const words of ["ENOSPC: no space left on device, write", "(HTTP code 500) server error - write /var/lib/docker/tmp/x: no space left on device"]) {
      expect(await ask(() => { throw new Error(words); })).toEqual({ status: 507, error: FULL });
      expect(reasonOf(new Error(words))).toBe(FULL);
    }
    const job = startJob({ kind: "backup", subject: "all", title: "Make a copy" }, async () => { save(); });
    expect(await jobEnd(job.id)).toMatchObject({ state: "failed", error: FULL });
  });

  it("says what the person can change, and nothing of what happened inside", async () => {
    expect(await ask(() => { throw new Refusal("Choose another name.", 409); })).toEqual({ status: 409, error: "Choose another name." });
    const { status, error } = await ask(() => { throw new Error("connect ECONNREFUSED /run/secret-place.sock"); });
    expect(status).toBe(500);
    expect(error).toMatch(/^That didn't work\. Try again\./);
    expect(error).not.toContain("secret-place");
  });
});
