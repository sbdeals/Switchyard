/**
 * Whether the engine has Switchyard's tools, as they are now.
 *
 * It reads their list once, and again when it hears that there is a new one: on
 * the line that it keeps open, or in front of the next answer. Conversations
 * that are open then get the new list only when it is asked to reload.
 *
 * A change in its settings would do the same, but then it takes its line to us
 * down first, and on a busy computer it can forget to put it up again. It says
 * "connecting" for ever then, and only a restart helps.
 */
import type { Line } from "../gateway/mcp";
import { EngineError } from "./link";

export interface Engine { call<T>(method: string, params?: object): Promise<T> }

/** "old": another list than now. "away": it can't reach us. "stuck": it says that it is trying, and isn't. */
export type ToolsAre = "there" | "old" | "away" | "stuck";

/** The list as it is now. `stamp`: see `stampOf`. */
export interface Now { howMany: number; stamp: string }

interface Status { servers?: { name: string; connected: boolean; status: string; tools: number }[] }

/** One for all copies of this file. `read`: the list that it has. Null: Switchyard has only just started and doesn't know. */
const g = globalThis as unknown as { __switchyardToolLine?: { read: string | null; listeners: Set<() => void> } };
const state = (g.__switchyardToolLine ??= { read: null, listeners: new Set() });

export const toolLine = {
  isOld: (stamp) => state.read !== stamp,
  wasRead(stamp: string | null) { state.read = stamp; },
  listen(tell) {
    state.listeners.add(tell);
    return () => { state.listeners.delete(tell); };
  },
} satisfies Line;

export async function lookAtTools(engine: Engine, now: Now): Promise<ToolsAre> {
  const { servers } = await engine.call<Status>("mcp.servers.status");
  const ours = servers?.find(({ name }) => name === "switchyard");
  if (ours?.connected) return ours.tools === now.howMany && !toolLine.isOld(now.stamp) ? "there" : "old";
  return ours?.status === "connecting" ? "stuck" : "away";
}

/** Until it has them, and every open conversation too, or `forMs` is over. */
export async function bringTools(engine: Engine, now: () => Promise<Now>, forMs = 45_000): Promise<ToolsAre> {
  const until = Date.now() + forMs;
  for (let wait = 250; ; wait = Math.min(wait * 2, 5_000)) {
    const are = await lookAtTools(engine, await now());
    if (are === "old") for (const tell of state.listeners) tell();
    // Puts the line up, or hands the list on. After a longer break it refuses this because of an old mistake that it still remembers, and does it all the same.
    else await engine.call("reload.mcp", { confirm: true }).catch((error) => { if (!(error instanceof EngineError)) throw error; });
    if (are === "there" || Date.now() + wait > until) return are;
    await new Promise((resolve) => { setTimeout(resolve, wait); });
  }
}
