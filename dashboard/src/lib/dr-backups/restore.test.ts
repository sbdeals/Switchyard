import { describe, expect, it } from "vitest";
import { verifyRestore } from "./restore";
import { RecoveryError } from "./validation";
import type { BackupSegment, RestoreInput } from "./types";

const start = "2026-08-14T01:00:00Z";
const end = "2026-08-14T02:00:00.000Z";
const base: BackupSegment = {
  id: "snap-1", type: "snapshot", parentId: null, start, end: start,
  bytes: 1024, sha256: "a".repeat(64), observedSha256: "A".repeat(64),
};
const wal: BackupSegment = {
  ...base, id: "log-1", type: "wal", parentId: base.id, start, end, bytes: 100,
};
const plan: RestoreInput = {
  kind: "postgres", targetTime: "2026-08-14T01:05:00Z", availableBytes: 1349, chain: [base, wal],
};

describe("point-in-time restore assessment", () => {
  it("replays whole WAL files through the target and budgets 20% extra space", () => {
    const report = verifyRestore(plan);
    expect(report).toMatchObject({ dryRun: true, ready: true, requiredBytes: 1349, segments: 2 });
    expect(report.checks.every(check => check.passed)).toBe(true);
    expect(verifyRestore({ ...plan, availableBytes: 1348 }).ready).toBe(false);
    expect(verifyRestore({ ...plan, targetTime: start })).toMatchObject({
      ready: true, requiredBytes: 1229, segments: 1,
    });
  });

  it.each(["redis", "volume"])("requires an exact available %s snapshot", kind => {
    const input = { ...plan, kind, chain: [base, { ...wal, type: "incremental" }] };
    expect(verifyRestore(input).ready).toBe(false);
    expect(verifyRestore({ ...input, targetTime: end }).ready).toBe(true);
    expect(verifyRestore({ ...plan, kind, targetTime: end }).ready).toBe(false);
  });

  it.each([
    { start: "2026-08-14T01:00:01Z" }, { start: "2026-08-14T00:55:00Z" },
    { parentId: null }, { parentId: "elsewhere" }, { id: base.id }, { type: "incremental" },
    { observedSha256: "b".repeat(64) }, { observedSha256: "short" }, { end: start },
  ])("flags a broken chain, %j", change => {
    const report = verifyRestore({ ...plan, chain: [base, { ...wal, ...change }] });
    expect(report.ready).toBe(false);
    expect(report.checks.some(check => !check.passed)).toBe(true);
  });

  it("rejects missing bases, unreachable times and mismatched base checksums", () => {
    expect(verifyRestore({ ...plan, chain: [wal] }).ready).toBe(false);
    for (const targetTime of ["2026-08-14T00:59:59Z", "2026-08-14T02:00:01Z"]) {
      expect(verifyRestore({ ...plan, targetTime }).ready).toBe(false);
    }
    const report = verifyRestore({ ...plan, chain: [{ ...base, sha256: "private" }, wal] });
    expect(report.ready).toBe(false);
    expect(JSON.stringify(report)).not.toContain("private");
  });

  it.each([
    { targetTime: "2026-02-29T02:00:00Z" }, { targetTime: "yesterday" },
    { availableBytes: 1.01 }, { availableBytes: -5 }, { availableBytes: Infinity },
    { chain: [] }, { chain: Array(513).fill(base) }, { chain: [{ ...base, id: "../snapshot" }] },
    { chain: [{ ...base, bytes: Number.MAX_SAFE_INTEGER }] }, { chain: [{ ...base, secret: "x" }] },
    { kind: "constructor" }, { restore: true },
  ])("rejects an invalid or unbounded manifest %#", change => {
    expect(() => verifyRestore({ ...plan, ...change })).toThrow(RecoveryError);
  });
});
