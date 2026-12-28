/** Tells every open page what just happened. In memory: a page that reconnects loads its lists again. */
import "server-only";
import type { LiveEvent } from "./types";

type Listener = (event: LiveEvent) => void;
const g = globalThis as unknown as { __switchyardLive?: Set<Listener> };
const listeners = (g.__switchyardLive ??= new Set());

export function publish(event: LiveEvent): void {
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch {
      // One broken page must not keep the news from the others.
    }
  }
}

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
