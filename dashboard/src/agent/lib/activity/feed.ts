/** What the activity page shows: the list page by page, and what one can choose from. */
import "server-only";
import { listActivity } from "../core/activity";
import { all } from "../core/db";
import { getSettings } from "../core/settings";
import type { ActivityEntry, Actor, ActorKind } from "../core/types";
import { request } from "../dokploy";
import { actorsFor, nameFor, whoOf, type Filter } from "./filters";

export interface Feed {
  entries: ActivityEntry[];
  /** There is more further back. */
  older: boolean;
  /** The names under which the person who looks is in the list. */
  me: readonly string[];
}
export interface Choices {
  people: { who: string; name: string }[];
  /** `here`: it still exists, as far as anybody knows. */
  apps: { id: string; name: string; here: boolean }[];
}

export function feed(filter: Filter, me: readonly string[], { before, limit = 50 }: { before?: string; limit?: number } = {}): Feed {
  const rows = listActivity({
    before, ...actorsFor(filter.who, me), targetId: filter.app, failed: filter.failed, looks: filter.looks, limit: limit + 1,
  });
  return { entries: withoutLostConversations(rows.slice(0, limit)), older: rows.length > limit, me };
}

/** A conversation can be deleted. What was done in it stays, without a way to it. */
function withoutLostConversations(entries: ActivityEntry[]): ActivityEntry[] {
  const ids = JSON.stringify(entries.map(({ actor }) => actor.conversationId ?? ""));
  const there = new Set(all<{ id: string }>("SELECT id FROM conversations WHERE id IN (SELECT value FROM json_each(?))", ids).map(({ id }) => id));
  return entries.map((entry) => entry.actor.conversationId && !there.has(entry.actor.conversationId)
    ? { ...entry, actor: { kind: entry.actor.kind, name: entry.actor.name } } : entry);
}

const ORDER: readonly ActorKind[] = ["owner", "assistant", "agent", "system"];
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

export async function choices(me: readonly string[]): Promise<Choices> {
  const actors = all<Actor>("SELECT DISTINCT actor_kind AS kind, actor_name AS name FROM activity");
  const people = new Map<string, { who: string; name: string }>();
  for (const actor of actors.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || byName(a, b))) {
    const who = whoOf(actor, me);
    people.set(who, { who, name: who === "assistant" ? getSettings("assistant").name : nameFor(actor, me) });
  }
  const { me: you, assistant, ...others } = Object.fromEntries(people);
  return { people: [you, assistant, ...Object.values(others)].filter(Boolean), apps: await apps() };
}

type Tree = { name: string; environments?: Record<string, unknown>[] }[];
const KINDS = ["application", "compose", "postgres", "mysql", "mariadb", "mongo", "redis", "libsql"] as const;

async function apps(): Promise<Choices["apps"]> {
  // The last name of each. The names are only read for the newest line of an app.
  const known = all<{ id: string; name: string; project: string | null }>(
    `SELECT target_id AS id, target_name AS name, project FROM activity
      WHERE id IN (SELECT MAX(id) FROM activity WHERE target_id IS NOT NULL GROUP BY target_id) AND target_kind IN ('application', 'compose', 'database')`,
  );
  const tree = await request<Tree>("project.all").catch(() => null);
  const here = (tree ?? []).flatMap((project) => (project.environments ?? []).flatMap((environment) => KINDS.flatMap((kind) =>
    ((environment[kind === "application" ? "applications" : kind] ?? []) as Record<string, string>[])
      .map((app) => ({ id: app[`${kind}Id`], name: app.name, project: project.name, here: true })))));
  const ids = new Set(here.map(({ id }) => id));
  const apps = [...here, ...known.filter(({ id }) => !ids.has(id)).map((app) => ({ ...app, here: !tree }))];
  return apps.map(({ id, name, project, here }) => ({
    id, here,
    // Every project can have its own "db".
    name: project && apps.some((other) => other.name === name && other.id !== id) ? `${name} (${project})` : name,
  })).sort((a, b) => Number(b.here) - Number(a.here) || byName(a, b));
}
