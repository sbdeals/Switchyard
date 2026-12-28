/**
 * What the assistant does by itself, and when. The clock is Switchyard's, not
 * the engine's: so a task has the same tools and the same rules as a question
 * the owner types, and its results are an ordinary conversation.
 */
import "server-only";
import { moment } from "../backup/words";
import { actAs, SYSTEM } from "../core/actor";
import { finishActivity, recordActivity } from "../core/activity";
import { all, one, run } from "../core/db";
import { newId } from "../core/ids";
import { publish } from "../core/live";
import { Refusal } from "../core/route";
import { getSettings } from "../core/settings";
import { brainState } from "../models/state";
import { forgetOldFiles } from "./added";
import { addMessage, createConversation, getConversation, startAnswer } from "./conversations";
import { isAnswering, tell } from "./engine";
import { forgetRest } from "./forget";
import { line } from "./runtime";
import type { Schedule, Schedules } from "./types";
import { nextTime, ruleProblem, ruleWords, type Rule } from "./when";

const LOOK_EVERY_MS = 15_000;
/** Nobody was there at the time. Later than this, the next time is soon enough. */
const MAKE_UP_WITHIN_MS = 12 * 60 * 60_000;
/** The same for what has no next time. */
const ONCE_WITHIN_MS = 24 * 60 * 60_000;
/** From here on both sides are told that it is late. */
const LATE_MS = 10 * 60_000;
const MOST = 50;

interface Row {
  id: string; title: string; prompt: string; rule: string; is_on: number; next_at: number | null; last_at: number | null; conversation_id: string | null;
  /** How the answer to its last run ended. */
  ended?: string | null;
}

export const ownerZone = (): string => getSettings("assistant").timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
const ruleOf = (row: Row) => JSON.parse(row.rule) as Rule;
const changed = () => publish({ type: "settings", area: "schedules" });

const scheduleOf = (row: Row): Schedule => ({
  id: row.id, title: row.title, prompt: row.prompt, rule: ruleOf(row), on: row.is_on === 1, nextAt: row.is_on ? row.next_at : null, lastAt: row.last_at,
  lastOk: row.last_at === null || row.ended === "streaming" || starting.has(row.id) ? null : row.ended === "done",
  conversationId: row.conversation_id,
});

export function listSchedules(): Schedule[] {
  return all<Row>(`
    SELECT s.*, (SELECT status FROM messages WHERE conversation_id = s.conversation_id AND role = 'assistant' AND created_at >= s.last_at ORDER BY id LIMIT 1) AS ended
    FROM schedules s ORDER BY s.created_at`).map(scheduleOf);
}

export const schedules = (): Schedules => ({ schedules: listSchedules(), timezone: ownerZone() });

function rowOf(id: string): Row {
  const row = one<Row>("SELECT * FROM schedules WHERE id = ?", id);
  if (!row) throw new Refusal("This task isn't in the list anymore.", 404);
  return row;
}

export function addSchedule({ title, prompt, rule }: { title: string; prompt: string; rule: Rule }): Schedule {
  const problem = ruleProblem(rule);
  if (problem) throw new Refusal(problem);
  const next = nextTime(rule, ownerZone(), Date.now());
  if (next === null) throw new Refusal("That time is over already.");
  if (one<{ n: number }>("SELECT COUNT(*) AS n FROM schedules")!.n >= MOST) throw new Refusal(`There are ${MOST} tasks already. Remove one first.`);
  const id = newId("task");
  run("INSERT INTO schedules (id, title, prompt, rule, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?)", id, title, prompt, JSON.stringify(rule), next, Date.now());
  changed();
  return scheduleOf(rowOf(id));
}

export function switchSchedule(id: string, on: boolean): void {
  const next = nextTime(ruleOf(rowOf(id)), ownerZone(), Date.now());
  if (on && next === null) throw new Refusal("That time is over. Ask for it again with a new one.");
  run("UPDATE schedules SET is_on = ?, next_at = ? WHERE id = ?", on ? 1 : 0, next, id);
  changed();
}

/** What it said so far stays as a conversation. */
export function removeSchedule(id: string): Schedule {
  const schedule = scheduleOf(rowOf(id));
  run("DELETE FROM schedules WHERE id = ?", id);
  changed();
  return schedule;
}

// The platform scheduler has its own timer for workflows and recovery backups.
const g = globalThis as unknown as { __switchyardAssistantSchedules?: NodeJS.Timeout; __switchyardStarting?: Set<string> };
/** Those that are just being begun. A click can come twice. */
const starting = (g.__switchyardStarting ??= new Set());

/** Its last run isn't over, or the owner is asking something in its conversation. */
const isAtIt = ({ id, conversation_id }: Row): boolean => starting.has(id) || (conversation_id !== null && isAnswering(conversation_id));

/** One run: where the owner reads what comes of it, and its entry in the activity. */
interface Run { conversationId: string; entry: string }

function begin(row: Row, when: string): Run {
  const conversationId = row.conversation_id && getConversation(row.conversation_id) ? row.conversation_id : createConversation({ title: row.title, source: "schedule" }).id;
  run("UPDATE schedules SET last_at = ?, conversation_id = ? WHERE id = ?", Date.now(), conversationId, row.id);
  changed();
  addMessage({ conversationId, role: "event", content: `${when}: ${row.prompt}` });
  return { conversationId, entry: recordActivity({ actor: SYSTEM, action: "assistant.task", title: `Planned task “${row.title}”`, result: "waiting" }).id };
}

/** Nothing comes of it, and the owner reads why. */
function fail({ conversationId, entry }: Run, problem: string): void {
  startAnswer(conversationId).finish("failed", problem);
  finishActivity(entry, { result: "failed", error: problem });
}

const timeOf = (at: number): string => moment(at, Date.now(), ownerZone());

/**
 * Every time in the same conversation, but the assistant starts each one afresh: what it said last week costs nothing.
 * `plannedFor`: only if it is late.
 */
export async function runSchedule(id: string, plannedFor?: number): Promise<void> {
  const row = rowOf(id);
  if (isAtIt(row)) throw new Refusal("It is still busy in the conversation of this task. Try again when that is done.", 409);
  starting.add(id);
  try {
    const { conversationId, entry } = begin(row, plannedFor ? `Planned for ${timeOf(plannedFor)}, done late` : ruleWords(ruleOf(row)));
    const isTold = await tell(conversationId, [
      `It is time for a task that the owner has set up: "${row.title}".`, ...(plannedFor ? [`It was planned for ${timeOf(plannedFor)}, and is late.`] : []), row.prompt,
      "They will read this later, so begin with the result. If there is nothing worth telling, say that in one short sentence.",
    ].join("\n"), { task: { words: row.prompt, entry } });
    if (!isTold) fail({ conversationId, entry }, `Nothing can answer yet. ${brainState().text} Choose one under Brain.`);
  } finally { starting.delete(id); }
}

/** After a change of the owner's clock, or when the assistant is there again. What is done only once keeps its time, also if that is over. */
export function reckonAgain(): void {
  for (const row of all<Row>("SELECT * FROM schedules WHERE is_on = 1")) {
    const rule = ruleOf(row);
    run("UPDATE schedules SET next_at = ? WHERE id = ?", nextTime(rule, ownerZone(), rule.every === "once" ? 0 : Date.now()), row.id);
  }
  changed();
}

export async function runDue(now = Date.now()): Promise<void> {
  if (!getSettings("assistant").on) return;
  for (const row of all<Row>("SELECT * FROM schedules WHERE is_on = 1 AND next_at <= ? ORDER BY next_at", now)) {
    // The next look asks again.
    if (isAtIt(row)) continue;
    const isOnce = ruleOf(row).every === "once";
    const next = nextTime(ruleOf(row), ownerZone(), now);
    // First the next time, so that a task that brings Switchyard down can't do it again and again.
    run("UPDATE schedules SET next_at = ?, is_on = ? WHERE id = ?", next, next === null ? 0 : 1, row.id);
    const at = row.next_at!;
    if (now - at < (isOnce ? ONCE_WITHIN_MS : MAKE_UP_WITHIN_MS)) {
      await actAs(SYSTEM, () => runSchedule(row.id, now - at > LATE_MS ? at : undefined)).catch((error) => console.warn("[assistant] task:", error instanceof Error ? error.message : error));
    } else if (isOnce) fail(begin(row, `Planned for ${timeOf(at)}`), "The assistant wasn't there then, and now it is more than a day late. Ask for it again if you still want it.");
    else changed();
  }
}

export function startSchedules(): void {
  clearInterval(g.__switchyardAssistantSchedules);
  let busy = false;
  const look = () => {
    if (busy) return;
    busy = true;
    // If one can't be taken away, the next look tries again. The tasks don't wait for that.
    void forgetOldFiles().catch(() => {}).then(() => runDue()).finally(() => { busy = false; });
    void forgetRest().catch(() => {});
  };
  g.__switchyardAssistantSchedules = setInterval(look, LOOK_EVERY_MS);
  g.__switchyardAssistantSchedules.unref();
  look();
  // What was deleted before a restart ends as soon as the engine can hear it.
  void line().then(forgetRest).catch(() => {});
}
