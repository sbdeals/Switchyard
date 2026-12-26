import "server-only";
import { randomUUID } from "node:crypto";
import { nextRun, validateCron } from "@/lib/platform/cron";
import { appendEvent } from "./audit";
import { changeRecovery, readRecovery, type ScheduleEntry } from "./state";
import type { BackupAdapter, BackupSchedule } from "./types";
import { backupKind, check, checksumMatches, fields, label } from "./validation";

export async function saveSchedule(scope: string, input: unknown): Promise<BackupSchedule> {
  fields(input, ["id", "kind", "target", "cron", "keep", "enabled"]);
  const { id, cron, keep, enabled } = input;
  const kind = backupKind(input.kind);
  const target = label(input.target);
  check(id === undefined || typeof id === "string");
  check(typeof cron === "string" && validateCron(cron), "Enter a five-part UTC schedule.");
  check(typeof keep === "number" && Number.isInteger(keep) && keep >= 1 && keep <= 100,
    "Keep between 1 and 100 verified copies.");
  check(typeof enabled === "boolean");
  return changeRecovery(scope, state => {
    const old = state.schedules.find(e => e.schedule.id === id);
    check(id === undefined || old, "Schedule not found.");
    check(!old?.lease, "Wait for the current backup to finish.");
    check(!old || (old.schedule.kind === kind && old.schedule.target === target),
      "Create a separate schedule for a different source.");
    check(old || state.schedules.length < 64, "This account already has 64 schedules.");
    const schedule: BackupSchedule = {
      id: id ?? randomUUID(), encryption: "AES-256-GCM", checksum: "SHA-256",
      lastRun: null, status: "waiting", retained: 0,
      ...old?.schedule, kind, target, cron: cron.trim(), keep, enabled,
      nextRun: enabled ? nextRun(cron, new Date()).toISOString() : null,
    };
    if (old) old.schedule = schedule;
    else state.schedules.push({ schedule, copies: [] });
    appendEvent(scope, state.trail, {
      action: "schedule.save", target, outcome: "success", metadata: { kind, count: keep },
    });
    return schedule;
  });
}

/** Stopping a schedule must never delete the user's existing recovery copies. */
export async function removeSchedule(scope: string, id: unknown): Promise<void> {
  await changeRecovery(scope, state => {
    const index = state.schedules.findIndex(e => e.schedule.id === id);
    check(index >= 0, "Schedule not found.");
    const { schedule, lease } = state.schedules[index];
    check(!lease, "Wait for the current backup to finish.");
    state.schedules.splice(index, 1);
    appendEvent(scope, state.trail, {
      action: "schedule.remove", target: schedule.target, outcome: "success",
      metadata: { kind: schedule.kind, count: schedule.retained },
    });
  });
}

function due({ schedule, lease }: ScheduleEntry, now: Date) {
  return schedule.enabled && (lease ? lease.expires <= now.getTime() :
    schedule.nextRun !== null && Date.parse(schedule.nextRun) <= now.getTime());
}

async function dispatch(scope: string, adapter: BackupAdapter, id: string, now: Date) {
  // Claim inside a short transaction. No child processes or filesystem I/O
  // while holding a database lock. Other scheduler workers skip active leases.
  const runId = randomUUID();
  const claim = await changeRecovery(scope, state => {
    const entry = state.schedules.find(e => e.schedule.id === id);
    if (!entry || !due(entry, now)) return null;
    entry.lease = { runId, expires: now.getTime() + 30 * 60_000 };
    entry.schedule.status = "running";
    entry.schedule.lastRun = now.toISOString();
    entry.schedule.nextRun = nextRun(entry.schedule.cron, now).toISOString();
    // Only retry deletions authorized by an earlier verified export. Never
    // preemptively prune when someone has just lowered the retention limit.
    const retry = entry.copies.slice(entry.schedule.keep)
      .filter(copy => entry.pendingRemoval?.includes(copy.id)).map(copy => copy.id);
    return { schedule: entry.schedule, retry };
  });
  if (!claim) return;
  const { schedule, retry } = claim;

  const removed = new Set<string>();
  // A slow storage call can outlive the lease. Once another worker has
  // reclaimed it, stop before launching another exporter or deleting a copy.
  async function requireClaim() {
    const state = await readRecovery(scope);
    check(state.schedules.some(entry => entry.schedule.id === id && entry.lease?.runId === runId),
      "Backup lease expired.");
  }
  async function prune(ids: string[]) {
    for (const copyId of ids) {
      await requireClaim();
      await adapter.remove(scope, schedule, copyId);
      removed.add(copyId);
    }
  }
  let verified = false;
  try {
    // Refuse to accumulate unbounded copies if the storage system can create
    // archives but cannot remove them. The prior verified copy remains safe.
    await prune(retry);
    await requireClaim();
    const { sha256, observedSha256 } = await adapter.create(scope, schedule, runId);
    check(checksumMatches(sha256, observedSha256), "Backup checksum mismatch.");
    // Commit proof of the new copy before touching any previously verified file.
    const expired = await changeRecovery(scope, state => {
      const entry = state.schedules.find(e => e.lease?.runId === runId);
      check(entry, "Backup lease expired.");
      const copy = { id: runId, timestamp: now.toISOString(), sha256 };
      entry.copies = entry.copies.filter(copy => !removed.has(copy.id));
      entry.copies.unshift(copy);
      entry.schedule.latest = copy;
      entry.schedule.retained = entry.copies.length;
      entry.pendingRemoval = entry.copies.slice(entry.schedule.keep).map(item => item.id);
      return entry.pendingRemoval;
    });
    await prune(expired);
    verified = true;
  } catch {
    // Exporter errors may contain storage paths and credentials. Record the
    // outcome only. Failed retention is retried at the next scheduled time.
  }
  await changeRecovery(scope, state => {
    const entry = state.schedules.find(e => e.lease?.runId === runId);
    if (!entry) return;
    delete entry.lease;
    entry.copies = entry.copies.filter(copy => !removed.has(copy.id));
    entry.pendingRemoval = entry.pendingRemoval?.filter(copyId => !removed.has(copyId));
    entry.schedule.retained = entry.copies.length;
    entry.schedule.status = verified ? "verified" : "failed";
    appendEvent(scope, state.trail, {
      action: "backup.run", target: schedule.target, outcome: verified ? "success" : "failure",
      metadata: { kind: schedule.kind, count: entry.schedule.retained },
    });
  });
}

/** Coalesce missed ticks into one current snapshot per due schedule. */
export async function runDueBackups(scope: string, adapter: BackupAdapter, now?: Date): Promise<void> {
  const state = await readRecovery(scope);
  for (const entry of state.schedules) {
    // Earlier exports may have taken several minutes. Start this lease from
    // the current time, keeping an explicit clock for deterministic tests.
    const at = now ?? new Date();
    if (due(entry, at)) await dispatch(scope, adapter, entry.schedule.id, at);
  }
}
