/**
 * Who is behind the work that is running right now.
 *
 * A request from the owner's browser needs nothing: without a context, the
 * person who is signed in did it. Work that Switchyard starts for somebody
 * else (the assistant, Claude Code, the nightly backup) runs inside `actAs`.
 */
import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Actor } from "./types";

const g = globalThis as unknown as { __switchyardActor?: AsyncLocalStorage<Actor> };
const context = (g.__switchyardActor ??= new AsyncLocalStorage<Actor>());

export const SYSTEM: Actor = { kind: "system", name: "Switchyard" };

export function actAs<T>(actor: Actor, work: () => T): T {
  return context.run(actor, work);
}

/** undefined: a signed-in person's own request. */
export function currentActor(): Actor | undefined {
  return context.getStore();
}
