import "server-only";
import { Refusal } from "../core/route";
import { peers, sortOn } from "./links";
import type { PeerCheck } from "./types";

/** Verify order and the exact multiset without redoing the worker's sort. */
function verified(input: number[], reply: unknown): number[] | null {
  if (!reply || typeof reply !== "object" || !("values" in reply)) return null;
  const { values } = reply;
  if (!Array.isArray(values) || values.length !== input.length) return null;
  const counts = new Map<number, number>();
  for (const value of input) counts.set(value, (counts.get(value) ?? 0) + 1);
  let last = -Infinity;
  for (const value of values) {
    const remaining = counts.get(value);
    if (!remaining || value < last) return null;
    counts.set(value, remaining - 1);
    last = value;
  }
  return values;
}

function merge(a: number[], b: number[]): number[] {
  const result = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) result.push(a[i] <= b[j] ? a[i++] : b[j++]);
  return result.concat(a.slice(i), b.slice(j));
}

/** A repeatable workload with no project files or user data. Give each
 * computer one turn before filling its next slot. Bound total parallelism. */
export async function checkPeers(): Promise<PeerCheck> {
  const start = performance.now();
  const workers = (await peers()).filter(p => p.online && p.slots > p.busy)
    .map(({ id, name, slots, busy }) => ({ id, name, free: slots - busy, shards: 0 }));
  const slots = [];
  for (let i = 0; slots.length < 32; i++) {
    const available = workers.filter(w => w.free > i);
    if (!available.length) break;
    slots.push(...available.slice(0, 32 - slots.length));
  }
  if (!slots.length) throw new Refusal("No linked computer has a free slot. Resume sharing or wait for a job to finish.", 409);

  // Seeded signed integers include repeats, so duplicates matter in verification.
  let seed = 239;
  const input = Array.from({ length: slots.length * 4096 }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    return seed >> 16;
  });
  const pending = slots.map((_, i) => input.slice(i * 4096, (i + 1) * 4096));
  const completed: number[][] = [];
  const failed = new Set<string>();
  let retries = 0;
  while (pending.length) {
    const ready = slots.filter(w => !failed.has(w.id)).slice(0, pending.length);
    if (!ready.length || performance.now() - start > 20_000) throw new Refusal("Some parts could not be verified. Check the workers and try again.", 503);
    // The check has no side effects. Only failed parts return to the queue.
    const batch = pending.splice(0, ready.length);
    const results = await Promise.all(ready.map((w, i) => sortOn(w.id, batch[i]).catch(() => null)));
    results.forEach((reply, i) => {
      const sorted = verified(batch[i], reply);
      if (sorted) {
        completed.push(sorted);
        ready[i].shards++;
      } else {
        pending.push(batch[i]);
        failed.add(ready[i].id);
        retries++;
      }
    });
  }
  while (completed.length > 1) completed.push(merge(completed.shift()!, completed.shift()!));
  const combined = verified(input, { values: completed[0] });
  if (!combined) throw new Refusal("The combined result could not be verified.", 503);
  return {
    count: combined.length, shards: slots.length, retries, elapsedMs: Math.round(performance.now() - start),
    workers: workers.map(({ id, name, shards }) => ({ id, name, shards })),
  };
}
