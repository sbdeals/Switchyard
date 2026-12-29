/** The record of everything that changed: who, what, when, and how it ended. */
import "server-only";
import { redactErrorMessage } from "../error-redaction";
import { classifyWorkspaceError } from "../workspace-error";
import { all, one, run } from "./db";
import { DISK_FULL, isDiskFull } from "./disk-full";
import { newId, pastId } from "./ids";
import { publish } from "./live";
import type { ActivityEntry, ActivityResult, Actor, ActorKind, Target, TargetKind } from "./types";

/** Older entries are removed; a home server runs for years. Looks must not push out changes. */
const KEEP = 50_000;
const KEEP_LOOKS = 5_000;
/** Things an assistant only looked at: "look.read_logs". */
const LOOK = "look.%";
/** What is found later than this after it happened is history, not news. */
const NEWS_MS = 60 * 60_000;

/** Dokploy's words for an app that was deleted after the list was made. */
const GONE = /"message":"[\w ]+ not found"/i;

/** Why something didn't work, for the owner. */
export function reasonOf(error: unknown): string {
  if (error instanceof Error && error.name === "AbortError") return "It was stopped before it was done.";
  if (isDiskFull(error)) return DISK_FULL;
  if (classifyWorkspaceError(error) === "unreachable") return "Dokploy, the program that runs your apps, didn't answer, so nobody knows whether it was done.";
  if (error instanceof Error && GONE.test(error.message)) return "It isn't there anymore.";
  return redactErrorMessage(error, "It didn't work, and there is no useful message.").slice(0, 400);
}

export interface NewActivity {
  actor: Actor;
  action: string;
  title: string;
  detail?: string;
  target?: Target | null;
  result: ActivityResult;
  error?: string | null;
  ms?: number | null;
  approvalId?: string | null;
  /** It happened earlier and is only found now. Found again (the same `key`), it stays one entry. */
  found?: { at: number; key: string };
}

interface Row {
  id: string; at: number; actor_kind: string; actor_name: string; action: string; title: string; detail: string;
  target_kind: string | null; target_id: string | null; target_name: string | null; project: string | null;
  result: string; error: string | null; ms: number | null; conversation_id: string | null; approval_id: string | null;
}

function fromRow(row: Row): ActivityEntry {
  return {
    id: row.id,
    at: row.at,
    actor: {
      kind: row.actor_kind as ActorKind,
      name: row.actor_name,
      ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
    },
    action: row.action,
    title: row.title,
    detail: row.detail,
    target: row.target_id ? {
      kind: row.target_kind as TargetKind, id: row.target_id, name: row.target_name ?? row.target_id,
      ...(row.project ? { project: row.project } : {}),
    } : null,
    result: row.result as ActivityResult,
    error: row.error,
    ms: row.ms,
    approvalId: row.approval_id,
  };
}

const columnsOf = (target?: Target | null): Pick<Row, "target_kind" | "target_id" | "target_name" | "project"> =>
  ({ target_kind: target?.kind ?? null, target_id: target?.id ?? null, target_name: target?.name ?? null, project: target?.project ?? null });

let sinceTrim = 0;

export function recordActivity(entry: NewActivity): ActivityEntry {
  const { found } = entry;
  const row: Row = {
    id: found ? pastId("act", found.at, found.key) : newId("act"),
    at: found?.at ?? Date.now(),
    actor_kind: entry.actor.kind,
    actor_name: entry.actor.name,
    action: entry.action,
    title: entry.title,
    detail: entry.detail ?? "",
    ...columnsOf(entry.target),
    result: entry.result,
    error: entry.error ?? null,
    ms: entry.ms ?? null,
    conversation_id: entry.actor.conversationId ?? null,
    approval_id: entry.approvalId ?? null,
  };
  const names = Object.keys(row);
  run(`INSERT ${found ? "OR IGNORE " : ""}INTO activity (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, ...Object.values(row));
  if (++sinceTrim >= 200) {
    sinceTrim = 0;
    for (const [which, keep] of [["LIKE", KEEP_LOOKS], ["NOT LIKE", KEEP]] as const) {
      run(`DELETE FROM activity WHERE action ${which} ? AND id < (SELECT id FROM activity WHERE action ${which} ? ORDER BY id DESC LIMIT 1 OFFSET ?)`, LOOK, LOOK, keep - 1);
    }
  }
  const saved = fromRow(row);
  if (Date.now() - saved.at < NEWS_MS) publish({ type: "activity", entry: saved });
  return saved;
}

/** Something that was written down as "waiting" is over. Null: its line is gone. */
export function finishActivity(
  id: string, { target, ...end }: Pick<NewActivity, "result"> & Partial<Pick<NewActivity, "title" | "target" | "detail" | "error" | "ms">>,
): ActivityEntry | null {
  const set = { ...end, ...(target ? columnsOf(target) : {}) };
  if (!run(`UPDATE activity SET ${Object.keys(set).map((name) => `${name} = ?`).join(", ")} WHERE id = ?`, ...Object.values(set).map((value) => value ?? null), id)) return null;
  const entry = fromRow(one<Row>("SELECT * FROM activity WHERE id = ?", id)!);
  publish({ type: "activity", entry });
  return entry;
}

export interface ActivityFilter {
  /** Only entries older than this one: the id of the last entry of the previous page. */
  before?: string;
  actor?: ActorKind;
  /** Only by somebody of these names. One person can be there with their name and with their address. */
  names?: readonly string[];
  targetId?: string;
  /** Only about these apps, or about anything in projects of these names. */
  within?: { apps: readonly string[]; projects: readonly string[] };
  conversationId?: string;
  /** Also what was only looked at. */
  looks?: boolean;
  /** Only what did not work. */
  failed?: boolean;
  /** Only entries from this moment on. */
  since?: number;
  limit?: number;
}

export function listActivity({ before, actor, names, targetId, within, conversationId, looks = false, failed = false, since, limit = 50 }: ActivityFilter = {}): ActivityEntry[] {
  const where: string[] = [];
  const values: (string | number)[] = [];
  const add = (sql: string, value: string | number | undefined) => {
    if (value) { where.push(sql); values.push(value); }
  };
  add("id < ?", before);
  add("actor_kind = ?", actor);
  add("target_id = ?", targetId);
  add("conversation_id = ?", conversationId);
  add("at >= ?", since);
  if (names) { where.push(`actor_name IN (${names.map(() => "?").join(", ")})`); values.push(...names); }
  if (within) {
    where.push("(target_id IN (SELECT value FROM json_each(?)) OR project IN (SELECT value FROM json_each(?)))");
    values.push(JSON.stringify(within.apps), JSON.stringify(within.projects));
  }
  if (failed) where.push("result = 'failed'");
  if (!looks) add("action NOT LIKE ?", LOOK);
  return all<Row>(
    `SELECT * FROM activity ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`,
    ...values, Math.min(Math.max(1, Math.trunc(limit)), 200),
  ).map(fromRow);
}
