import { timingSafeEqual } from "node:crypto";
import type { BackupKind } from "./types";

/** Only fixed messages. Inputs can include credentials even in unexpected fields. */
export class RecoveryError extends Error {}

export function check(condition: unknown, message = "Invalid recovery settings."): asserts condition {
  if (!condition) throw new RecoveryError(message);
}

export function fields(value: unknown, allowed: string[]): asserts value is Record<string, unknown> {
  check(typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).every(key => allowed.includes(key)));
}

export function backupKind(kind: unknown): BackupKind {
  check(kind === "postgres" || kind === "redis" || kind === "volume", "Choose Postgres, Redis or a named volume.");
  return kind;
}

export function label(value: unknown): string {
  check(typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(value)
    && !value.includes("..") && !Object.hasOwn(Object.prototype, value), "Use a valid service, volume or backup name.");
  return value;
}

export function bytes(value: unknown, minimum = 1): number {
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= minimum,
    "Enter a whole number of bytes.");
  return value;
}

export function checksumMatches(expected: unknown, observed: unknown): boolean {
  return typeof expected === "string" && typeof observed === "string" &&
    /^[a-fA-F0-9]{64}$/.test(expected) && /^[a-fA-F0-9]{64}$/.test(observed) &&
    timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(observed, "hex"));
}
