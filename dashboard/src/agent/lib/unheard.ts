import { createContext } from "react";

/** What a form belongs to, for a message that comes after it was closed: "whoami, Compose". */
export const Place = createContext("Apps");

/** What went wrong with some work after its form was closed. The frame around all pages shows it. */
export type Unheard = { id: number; place: string; text: string };

let unheard: Unheard[] = [];
let last = 0;
const listeners = new Set<() => void>();

function set(next: Unheard[]) {
  unheard = next;
  for (const listener of listeners) listener();
}

export const getUnheard = () => unheard;
export const tellUnheard = (place: string, text: string) => set([...unheard, { id: ++last, place, text }]);
export const dismissUnheard = (id: number) => set(unheard.filter((one) => one.id !== id));

export function subscribeUnheard(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

type Notes = { failure: string };
/** Of the work that begins right now: an action finds its notes only while it is being called. */
let beginning: Notes | null = null;

/** Does some work, and says how a change in it failed. */
export async function noting(work: () => Promise<void>): Promise<Notes> {
  const notes = beginning = { failure: "" };
  const done = work();
  beginning = null;
  await done;
  return notes;
}

/** Notes how a change failed, for the work that called it. An empty text means that the owner didn't want it after all. */
export async function noteFailure<T extends { ok: boolean }>(change: Promise<T>): Promise<T> {
  const notes = beginning;
  const result = await change;
  if (notes && !result.ok && "error" in result) notes.failure = String(result.error);
  return result;
}
