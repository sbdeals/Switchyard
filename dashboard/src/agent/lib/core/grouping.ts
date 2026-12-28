/** Several calls that are one action in the eyes of the owner. */
import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { finishActivity, reasonOf, recordActivity } from "./activity";
import type { Actor, Target } from "./types";

export interface Group { lines: string[]; target: Target | null }
const g = globalThis as unknown as { __switchyardGroup?: AsyncLocalStorage<Group>; __switchyardActiveGroups?: Set<string> };
const groups = (g.__switchyardGroup ??= new AsyncLocalStorage<Group>());
const active = (g.__switchyardActiveGroups ??= new Set<string>());

/** This process is still responsible for finishing the activity. */
export const isActiveGroup = (id: string) => active.has(id);

export function currentGroup(): Group | undefined {
  return groups.getStore();
}

/** How it ended, when that is more than "it didn't throw". `goesOn`: it hasn't yet, and `finishActivity` will say. */
export interface Outcome { title?: string; target?: Target | null; error?: string | null; goesOn?: boolean }

/** Run `work` and write it down as one entry, also when it fails. Its line is there from the beginning: a restart in between doesn't lose it. */
export async function asOneAction<T>(
  entry: { actor: Actor; action: string; title: string; target?: Target | null; approvalId?: string | null },
  work: () => Promise<T>,
  outcome: (value: T) => Outcome = () => ({}),
): Promise<{ value: T; id: string }> {
  const group: Group = { lines: [], target: entry.target ?? null };
  const startedAt = Date.now();
  const { id } = recordActivity({ ...entry, result: "waiting" });
  const end = ({ title = entry.title, target, error = null, goesOn = false }: Outcome) => finishActivity(id, {
    title, target: target ?? group.target, detail: group.lines.join("\n"),
    result: error ? "failed" : goesOn ? "waiting" : "done", error, ms: goesOn ? null : Date.now() - startedAt,
  });
  active.add(id);
  try {
    const value = await groups.run(group, work);
    end(outcome(value));
    return { value, id };
  } catch (error) {
    end({ error: reasonOf(error) });
    throw error;
  } finally {
    active.delete(id);
  }
}
