import { createHash, randomBytes } from "node:crypto";

/** Sorts by time, so lists stay in order even within one millisecond: `act_mc3k1x9f_4f2a9c`. */
let last = 0;
export function newId(prefix: string, now = Date.now()): string {
  last = Math.max(last + 1, now * 100);
  return `${prefix}_${last.toString(36)}_${randomBytes(5).toString("hex")}`;
}

/** For what happened earlier: sorts to its place in time, and the same `key` always gets the same id. */
export function pastId(prefix: string, at: number, key: string): string {
  return `${prefix}_${(at * 100).toString(36)}_${createHash("sha256").update(key).digest("hex").slice(0, 10)}`;
}
