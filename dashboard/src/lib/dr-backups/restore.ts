import { backupKind, bytes, check, checksumMatches, fields, label } from "./validation";
import type { BackupSegment, RestoreReport } from "./types";

function timestamp(value: unknown): number {
  const message = "Use a UTC timestamp with seconds and a final Z.";
  check(typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(value), message);
  const ms = Date.parse(value);
  // Date.parse normalizes invalid calendar dates and 24:00.
  check(Number.isFinite(ms) && new Date(ms).toISOString() === value.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z"), message);
  return ms;
}

function segment(value: unknown) {
  fields(value, ["id", "type", "parentId", "start", "end", "bytes", "sha256", "observedSha256"]);
  const { id, type, parentId, start, end, sha256, observedSha256 } = value;
  check(type === "snapshot" || type === "wal" || type === "incremental", "Unknown backup segment.");
  return {
    id: label(id), type: type as BackupSegment["type"], parentId: parentId === null ? null : label(parentId),
    start: timestamp(start), end: timestamp(end), bytes: bytes(value.bytes),
    verified: checksumMatches(sha256, observedSha256),
  };
}

/**
 * Read-only assessment of a manifest and independent scan supplied by the operator.
 * It cannot attest to a file absent from this host or initiate a restore.
 */
export function verifyRestore(input: unknown): RestoreReport {
  fields(input, ["kind", "targetTime", "availableBytes", "chain"]);
  const kind = backupKind(input.kind);
  const target = timestamp(input.targetTime);
  const availableBytes = bytes(input.availableBytes, 0);
  check(Array.isArray(input.chain) && input.chain.length > 0 && input.chain.length <= 512,
    "Provide a base snapshot and up to 511 additional backup segments.");
  const chain = input.chain.map(segment);
  const ids = new Set(chain.map(s => s.id));
  const linked = ids.size === chain.length && chain.every((s, i) => i === 0
    ? s.type === "snapshot" && s.parentId === null && s.start <= s.end
    : s.parentId === chain[i - 1].id && s.type === (kind === "postgres" ? "wal" : "incremental"));
  const continuous = chain.every((s, i) => i === 0 || (s.start === chain[i - 1].end && s.end > s.start));
  const verified = chain.every(s => s.verified);
  // A Redis or volume snapshot cannot be replayed to a time between snapshots.
  const stop = chain.findIndex(s => s.end >= target);
  const reachable = stop >= 0 && target >= chain[0].end && (kind === "postgres" || chain[stop].end === target);
  const needed = stop < 0 ? chain : chain.slice(0, stop + 1);
  const total = needed.reduce((n, s) => n + s.bytes, 0);
  const requiredBytes = total + Math.ceil(total / 5);
  check(Number.isSafeInteger(requiredBytes), "The estimated restore size is too large.");
  const checks = [
    { label: "Backup chain", passed: linked, detail: linked ? "Every part links to the base copy." : "Check the base copy, part types and links." },
    { label: "Checksums", passed: verified, detail: verified ? "All supplied scans match." : "Scan each part again and compare its SHA-256 with the original." },
    { label: "Coverage", passed: continuous, detail: continuous ? "The parts cover consecutive periods." : "Check for missing or overlapping periods." },
    { label: "Restore time", passed: reachable, detail: reachable ? "The selected time is covered." : kind === "postgres" ? "Choose a time between the completed base copy and the last log." : "Choose an exact snapshot end time." },
    { label: "Free space", passed: availableBytes >= requiredBytes, detail: "Estimate includes 20% working space above the supplied uncompressed sizes." },
  ];
  return { dryRun: true, ready: checks.every(c => c.passed), requiredBytes, availableBytes, segments: needed.length, checks };
}
