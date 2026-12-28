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
export type ToolsAre = "there" | "old" | "away" | "stuck" | "unverified";

/** The list as it is now. `stamp`: see `stampOf`. */
export interface Now { howMany: number; stamp: string }

interface Status { servers?: { name: string; connected: boolean; status: string; tools: number }[] }

/** One for all copies of this file. `read`: the list that it has. Null: Switchyard has only just started and doesn't know. */
const g = globalThis as unknown as { __switchyardToolLine?: { read: string | null; deferred: string | null; listeners: Set<() => void> } };
const state = (g.__switchyardToolLine ??= { read: null, deferred: null, listeners: new Set() });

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
  if (ours?.connected) {
    if (ours.tools !== now.howMany) return "old";
    if (state.read === null && !state.listeners.size && (state.deferred === null || state.deferred === now.stamp)) return "unverified";
    return toolLine.isOld(now.stamp) ? "old" : "there";
  }
  return ours?.status === "connecting" ? "stuck" : "away";
}

/** A real tools/list after a deferred start still has to reach open chats. */
export async function toolsNeedRefresh(engine: Engine, now: Now): Promise<boolean> {
  const are = await lookAtTools(engine, now);
  return are !== "unverified" && (are !== "there" || state.deferred !== null);
}

/** Until it has them, and every open conversation too, or `forMs` is over. */
export async function bringTools(engine: Engine, now: () => Promise<Now>, forMs = 45_000): Promise<ToolsAre> {
  const until = Date.now() + forMs;
  const grace = Math.min(until, Date.now() + 1_000);
  for (let wait = 250; ; wait = Math.min(wait * 2, 5_000)) {
    const current = await now();
    const are = await lookAtTools(engine, current);
    // Hermes can outlive the dashboard and lose its notification stream.
    // Give the door a moment to reconnect. Leave read unknown so the next
    // ping or tool call still tells Hermes to fetch the current list.
    if (are === "unverified") {
      const left = grace - Date.now();
      if (left <= 0 || state.deferred !== null) {
        state.deferred = current.stamp;
        return are;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(wait, left)));
      continue;
    }
    if (are === "old") for (const tell of state.listeners) tell();
    // Puts the line up, or hands the list on. After a longer break it refuses this because of an old mistake that it still remembers, and does it all the same.
    else await engine.call("reload.mcp", { confirm: true }).catch((error) => { if (!(error instanceof EngineError)) throw error; });
    if (are === "there") state.deferred = null;
    if (are === "there" || Date.now() + wait > until) return are;
    await new Promise((resolve) => { setTimeout(resolve, wait); });
  }
}
