import type { DataClassification, WireHopStatus } from "./types";

/** Only fixed, non-reflective errors cross the API boundary. */
export class WireBusError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

export function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new WireBusError(400, "INVALID_ENVELOPE");
}

export function isDataClass(value: unknown): value is DataClassification {
  return value === "public" || value === "internal" || value === "private" || value === "restricted-pii";
}

export function isHopStatus(value: unknown): value is WireHopStatus {
  return value === "queued" || value === "running" || value === "succeeded" ||
    value === "failed" || value === "dead_lettered" || value === "replayed";
}

// Also covers identifiers embedded in text or in object keys. Bound each
// repetition so a long run of punctuation cannot trigger quadratic scans.
export function looksSensitive(value: string): boolean {
  return /@|(?:\d[ ().+_/-]{0,4}){9}|\d{3}[-_. ]\d{4}|\d{1,4}[-_/]\d{1,2}[-_/]\d{2,4}/.test(value)
    || /(?:bearer|basic|password|secret|token|api[_-]?key|cookie|authorization|private[_-]?key)[:=_\s-]/i.test(value)
    || /(?:^|[.:_/-])(?:sk|rk|gh[pousr]|github_pat|xox[baprs])[_-][\w-]{5,}|(?:AKIA|ASIA|AIza)[\w-]{12,}|eyJ[\w-]+\.[\w-]+\./i.test(value);
}

/** Opaque IDs only. Never interpret user input as a path or accept credentials. */
export function isWireId(value: unknown): value is string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-][a-zA-Z0-9_:.-]{0,127}$/.test(value)) return false;
  if (/^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(value)) return true;
  return !value.includes("..") && !looksSensitive(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// A PAN can also be a syntactically valid hex span. Reject numeric identities
// matching a payment-card prefix and checksum at the untrusted ingress.
export function isSpanId(value: unknown): value is string {
  if (typeof value !== "string" || !/^[a-f0-9]{16}$/.test(value) || /^0+$/.test(value)) return false;
  if (!/^[2-6]\d{15}$/.test(value)) return true;
  const checksum = Array.from(value).reduce((total, digit, i) => {
    const n = Number(digit) * (i % 2 ? 1 : 2);
    return total + (n > 9 ? n - 9 : n);
  }, 0);
  return checksum % 10 !== 0;
}

export function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19);
}
