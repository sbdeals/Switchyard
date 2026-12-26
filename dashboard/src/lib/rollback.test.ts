import { describe, expect, it } from "vitest";
import { planRollback } from "./rollback";

const target = {
  deploymentId: "earlier", status: "done", createdAt: "2026-08-12T10:00:00Z", rollbackId: "saved",
};
const active = {
  deploymentId: "current", status: "done", createdAt: "2026-08-12T11:00:00Z", rollbackId: "live",
};

describe("planning a registry rollback", () => {
  it("derives the current release from success times across offsets and unordered failed attempts", () => {
    const failed = { ...active, deploymentId: "failed", status: "error", createdAt: "2026-08-12T12:00:00Z" };
    const older = { ...target, createdAt: "2026-08-12T12:00:00+02:00" };
    const history = Object.freeze([failed, older, active]);
    expect(planRollback(history, "earlier", "current")).toEqual({
      ok: true, target: older, current: active, rollbackId: "saved",
    });
    expect(planRollback(history, "current")).toMatchObject({ code: "active" });
    expect(planRollback(history, "failed")).toMatchObject({ code: "unsuccessful" });
  });

  it("rejects missing, duplicate and stale selections", () => {
    expect(planRollback([active], "missing")).toMatchObject({ code: "forbidden" });
    expect(planRollback([active, target, target], "earlier")).toMatchObject({ code: "forbidden" });
    expect(planRollback([active, target], "earlier", "stale")).toMatchObject({ code: "changed" });
    expect(planRollback([active, { ...target, createdAt: active.createdAt }], "earlier")).toMatchObject({ code: "ambiguous" });
    expect(planRollback([active, { ...target, createdAt: "" }], "earlier")).toMatchObject({ code: "ambiguous" });
  });

  it.each(["running", "queued", "building", "pending"])("blocks competing %s work", (status) => {
    expect(planRollback([active, target, { ...active, deploymentId: "new", status }], "earlier")).toMatchObject({ code: "busy" });
  });

  it.each([undefined, null, "", " ", "../path"])("refuses to guess an artifact from a commit or tag when rollbackId is %s", (rollbackId) => {
    const row = { ...target, rollbackId, commitHash: "abcd123", image: "demo:latest" };
    expect(planRollback([active, row], "earlier")).toMatchObject({ ok: false, code: "no_snapshot", error: expect.stringContaining("registry") });
  });
});
