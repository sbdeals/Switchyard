/** What the assistant is doing right now. In memory: after a restart it wakes up again. */
import "server-only";
import { publish } from "../core/live";
import type { Presence } from "../core/types";

const g = globalThis as unknown as { __switchyardPresence?: { presence: Presence; note: string } };
const state = (g.__switchyardPresence ??= { presence: "off", note: "" });

export function getPresence(): { presence: Presence; note: string } {
  return { ...state };
}

/** `note`: said instead of the usual word, for example "Getting the brain ready, 40%". */
export function setPresence(presence: Presence, note = ""): void {
  if (state.presence === presence && state.note === note) return;
  state.presence = presence;
  state.note = note;
  publish({ type: "presence", presence, ...(note ? { note } : {}) });
}
