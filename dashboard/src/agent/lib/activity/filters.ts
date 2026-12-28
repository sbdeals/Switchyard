/** Which part of the activity list is shown. The page and the server use the same rules. */
import type { ActivityEntry, Actor, ActorKind } from "../core/types";

/** It is in the address of the page, so that a view can be linked. */
export interface Filter {
  /** "me", "assistant", or a kind with a name: "owner:Alex", "agent:Claude Code", "system:GitHub". Empty: everybody. */
  who: string;
  /** The id of an app. Empty: all of them. */
  app: string;
  failed: boolean;
  /** Also what assistants only looked at. */
  looks: boolean;
}

export const ALL: Filter = { who: "", app: "", failed: false, looks: false };

const WHO = /^(?:me|assistant|(?:owner|agent|system):.+)$/;

export function filterFrom(params: { get(name: string): string | null }): Filter {
  const who = params.get("who") ?? "";
  return { who: WHO.test(who) ? who : "", app: params.get("app") ?? "", failed: params.get("failed") === "1", looks: params.get("looks") === "1" };
}

/** "?who=me&failed=1", or nothing at all for everything. */
export function addressOf({ who, app, failed, looks }: Filter): string {
  const params = new URLSearchParams({ ...(who && { who }), ...(app && { app }), ...(failed && { failed: "1" }), ...(looks && { looks: "1" }) });
  return params.size ? `?${params}` : "";
}

/** `me`: the names under which the person who looks can be in the list, which are their name and their address. */
export function actorsFor(who: string, me: readonly string[]): { actor?: ActorKind; names?: readonly string[] } {
  if (!who) return {};
  if (who === "me") return { actor: "owner", names: me };
  if (who === "assistant") return { actor: "assistant" };
  const [kind, ...name] = who.split(":");
  return { actor: kind as ActorKind, names: [name.join(":")] };
}

const isMe = ({ kind, name }: Actor, me: readonly string[]) => kind === "owner" && me.includes(name);
export const nameFor = (actor: Actor, me: readonly string[]): string => (isMe(actor, me) ? "You" : actor.name);
/** The assistant is one, whatever it was called before. */
export const whoOf = (actor: Actor, me: readonly string[]): string =>
  isMe(actor, me) ? "me" : actor.kind === "assistant" ? "assistant" : `${actor.kind}:${actor.name}`;

export const isLook = ({ action }: Pick<ActivityEntry, "action">) => action.startsWith("look.");

/** Whether an entry that arrives now belongs into the view. */
export function fits(entry: ActivityEntry, filter: Filter, me: readonly string[]): boolean {
  const { actor, names } = actorsFor(filter.who, me);
  return (!actor || entry.actor.kind === actor) && (!names || names.includes(entry.actor.name))
    && (!filter.app || entry.target?.id === filter.app)
    && (!filter.failed || entry.result === "failed")
    && (filter.looks || !isLook(entry));
}
