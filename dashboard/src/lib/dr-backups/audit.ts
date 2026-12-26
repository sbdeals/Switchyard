import "server-only";
import { createHmac } from "node:crypto";
import type { AuditEvent, AuditFilter } from "./types";
import { check, checksumMatches } from "./validation";

export interface AuditTrail {
  events: AuditEvent[];
  head: string;
  sequence: number;
}

export function emptyTrail(): AuditTrail {
  return { events: [], head: "0".repeat(64), sequence: 0 };
}

export function recoveryKey(scope: string, purpose: "audit" | "wrap"): Buffer {
  const master = process.env.SWITCHYARD_SESSION_SECRET;
  if (!master) throw new Error("Recovery keys unavailable.");
  return createHmac("sha256", master).update(`switchyard/recovery/v1/${purpose}/${scope}`).digest();
}

function digest(key: Buffer, event: Omit<AuditEvent, "hash">): string {
  return createHmac("sha256", key).update(JSON.stringify(event)).digest("hex");
}

// The head and sequence live inside the authenticated state envelope. Check
// before filtering or appending so neither a search nor a new event hides gaps.
const LIMIT = 500;
export function auditValid(scope: string, trail: AuditTrail): boolean {
  if (trail.events.length !== Math.min(LIMIT, trail.sequence)) return false;
  const key = recoveryKey(scope, "audit");
  let previous = trail.sequence <= LIMIT ? emptyTrail().head : trail.events[0].previousHash;
  let index = trail.sequence - trail.events.length;
  for (const { hash, ...event } of trail.events) {
    if (event.sequence !== ++index || event.previousHash !== previous || event.actor !== scope ||
        !checksumMatches(hash, digest(key, event))) return false;
    previous = hash;
  }
  return previous === trail.head;
}

type Entry = Pick<AuditEvent, "action" | "outcome" | "target" | "metadata">;

/** Internal callers supply validated identifiers. Ignore all unknown metadata. */
export function appendEvent(scope: string, trail: AuditTrail, entry: Entry) {
  check(auditValid(scope, trail), "Audit verification failed. Review the stored audit trail.");
  const metadata: AuditEvent["metadata"] = {};
  const { kind, count, version } = entry.metadata;
  if (kind === "postgres" || kind === "redis" || kind === "volume") metadata.kind = kind;
  if (Number.isSafeInteger(count)) metadata.count = count;
  if (Number.isSafeInteger(version)) metadata.version = version;
  const event = {
    sequence: trail.sequence + 1, timestamp: new Date().toISOString(),
    actor: scope, action: entry.action, target: entry.target, outcome: entry.outcome, metadata,
    previousHash: trail.head,
  };
  trail.head = digest(recoveryKey(scope, "audit"), event);
  trail.sequence = event.sequence;
  trail.events.push({ ...event, hash: trail.head });
  if (trail.events.length > LIMIT) trail.events.shift();
}

export function searchEvents(trail: AuditTrail, filter: AuditFilter) {
  const { query = "", action = "", outcome = "" } = filter;
  check([query, action, outcome].every(value => typeof value === "string" && value.length <= 128),
    "Shorten the audit filters.");
  const needle = query.trim().toLowerCase();
  return trail.events.filter(e =>
    (!action || e.action === action) && (!outcome || e.outcome === outcome) &&
    [e.actor, e.action, e.target, e.outcome, e.timestamp, e.metadata.kind ?? ""]
      .some(field => field.toLowerCase().includes(needle))
  ).reverse();
}
