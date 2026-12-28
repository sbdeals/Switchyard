/** What was said, and what was done to answer it. */
import "server-only";
import { all, one, run, transaction } from "../core/db";
import { changeSettings, getSettings } from "../core/settings";
import { newId, pastId } from "../core/ids";
import { publish } from "../core/live";
import type { Conversation, ConversationSource, Message, MessageStatus, Step } from "../core/types";
import { wordsAndFiles } from "./added-line";
import { goalOf, helperStep } from "./words";

const TITLE_LENGTH = 60;
/** A model writes many small pieces. Pages get each one; the disk gets them together. */
const SAVE_EVERY_MS = 700;
/** The disk was full. There may be room again. */
const SAVE_AGAIN_MS = 30_000;

interface ConversationRow {
  id: string; title: string; source: string; engine_ref: string | null; created_at: number; updated_at: number;
}
interface MessageRow {
  id: string; conversation_id: string; role: string; content: string; steps: string; status: string;
  model: string | null; meta: string; created_at: number; finished_at: number | null;
}

const toConversation = (row: ConversationRow): Conversation => ({
  id: row.id,
  title: row.title,
  source: row.source as ConversationSource,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/** What it takes to hand a question over, or to do that again. */
export interface Asked {
  /** What the assistant hears. */
  text: string;
  /** What the owner added to it. */
  files: string[];
  /** Something happened, and nobody typed it. */
  event: boolean;
  /** It hears nothing of what was said in this conversation before. */
  fresh: boolean;
  /** The owner only wants an answer. */
  onlyAsks: boolean;
  /** The activity has an entry that says how it ended. */
  entry?: string;
}

/** What nobody sees of a message. */
interface Meta {
  problem?: string;
  /** On what the owner said: the name under which their page sent it. Twice the same is one question. */
  sent?: string;
  /** The name under which the engine got what is answered here. */
  question?: string;
  /** Until it is answered. Missing: nobody asked, the engine told something by itself. */
  asked?: Asked;
  /** On the newest answer of that moment: the owner stopped everything. 0: the engine hasn't heard that yet. Otherwise when it had. */
  stop?: number;
  /** What was at work for it when it was stopped, by the engine's names. */
  jobs?: string[];
}
const metaOf = (row: Pick<MessageRow, "meta">) => JSON.parse(row.meta) as Meta;

function toMessage(row: MessageRow): Message {
  const { problem } = metaOf(row);
  return {
    id: row.id,
    conversationId: row.conversation_id,
    role: row.role as Message["role"],
    content: row.content,
    steps: JSON.parse(row.steps) as Step[],
    status: row.status as MessageStatus,
    model: row.model,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
    ...(problem ? { problem } : {}),
  };
}

/** The first words of what was asked, cut at a word. */
export function titleFrom(text: string): string {
  const { words, files } = wordsAndFiles(text);
  const line = (words || files.join(", ")).trim().replace(/\s+/g, " ");
  if (!line) return "New conversation";
  if (line.length <= TITLE_LENGTH) return line;
  const cut = line.slice(0, TITLE_LENGTH);
  const space = cut.lastIndexOf(" ");
  return `${(space > 20 ? cut.slice(0, space) : cut).replace(/[\s,.;:!?-]+$/, "")}…`;
}

function changed(id: string): Conversation {
  const conversation = getConversation(id)!;
  // It may have been deleted while somebody was still writing in it.
  if (conversation) publish({ type: "conversation", conversation });
  return conversation;
}

export function createConversation({ title = "New conversation", source = "chat" }: { title?: string; source?: ConversationSource } = {}): Conversation {
  const now = Date.now();
  const id = newId("talk", now);
  run("INSERT INTO conversations (id, title, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", id, title, source, now, now);
  return changed(id);
}

export function getConversation(id: string): Conversation | null {
  const row = one<ConversationRow>("SELECT * FROM conversations WHERE id = ?", id);
  return row ? toConversation(row) : null;
}

export function listConversations({ limit = 100 }: { limit?: number } = {}): Conversation[] {
  return all<ConversationRow>("SELECT * FROM conversations ORDER BY updated_at DESC, id DESC LIMIT ?", limit).map(toConversation);
}

/** Here. For everywhere see forget.ts. */
export function deleteConversation(id: string, keepMemories = false): boolean {
  return transaction(() => {
    const deleted = run("DELETE FROM conversations WHERE id = ?", id) === 1;
    // How that task went the last time was written there.
    run("UPDATE schedules SET conversation_id = NULL, last_at = NULL WHERE conversation_id = ?", id);
    forgetQuestions();
    const { memories } = getSettings("memory");
    if (deleted && memories.some((item) => item.conversationId === id)) {
      changeSettings("memory", { memories: memories.flatMap(({ conversationId, ...item }) =>
        conversationId === id ? (keepMemories === true ? [item] : []) : [{ ...item, conversationId }]) });
    }
    return deleted;
  });
}

/** What was asked in conversations that are gone, with everything it would have done. Whoever still carries one out has to find it. */
export const forgetQuestions = (): number =>
  run("DELETE FROM approvals WHERE status <> 'approved' AND conversation_id IS NOT NULL AND conversation_id NOT IN (SELECT id FROM conversations)");

/** What the assistant's engine calls this conversation. */
export function engineRef(id: string): string | null {
  return one<{ engine_ref: string | null }>("SELECT engine_ref FROM conversations WHERE id = ?", id)?.engine_ref ?? null;
}

export function conversationOf(engineRef: string): string | null {
  return one<{ id: string }>("SELECT id FROM conversations WHERE engine_ref = ?", engineRef)?.id ?? null;
}

export function setEngineRef(id: string, ref: string | null): void {
  run("UPDATE conversations SET engine_ref = ? WHERE id = ?", ref, id);
  if (ref) run("INSERT OR IGNORE INTO engine_sessions (ref, conversation_id) VALUES (?, (SELECT id FROM conversations WHERE id = ?))", ref, id);
}

/** Oldest first. The newest `limit` of them, or the last ones `before` a certain one. */
export function listMessages(conversationId: string, limit = 200, before = "~"): Message[] {
  return all<MessageRow>(
    "SELECT * FROM messages WHERE conversation_id = ? AND id < ? ORDER BY id DESC LIMIT ?", conversationId, before, limit,
  ).map(toMessage).reverse();
}

export function addMessage(message: {
  conversationId: string; role: Message["role"]; content: string; status?: MessageStatus; model?: string | null; meta?: Meta;
  /** When it was said, if that is only found out now. */
  at?: number;
}): Message {
  const now = message.at ?? Date.now();
  const status = message.status ?? "done";
  const row: MessageRow = {
    id: message.at ? pastId("msg", message.at, message.meta?.question ?? message.content) : newId("msg", now),
    conversation_id: message.conversationId, role: message.role, content: message.content,
    steps: "[]", status, model: message.model ?? null, meta: JSON.stringify(message.meta ?? {}), created_at: now,
    finished_at: status === "streaming" ? null : now,
  };
  const names = Object.keys(row);
  run(`INSERT INTO messages (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, ...Object.values(row));
  run("UPDATE conversations SET updated_at = MAX(updated_at, ?) WHERE id = ?", now, message.conversationId);
  const saved = toMessage(row);
  publish({ type: "message", message: saved });
  changed(message.conversationId);
  return saved;
}

/** An answer while it is being written. */
export interface Answer {
  readonly id: string;
  readonly message: Message;
  write(text: string): void;
  /** Replace what was written so far, for example when the engine sends the final text. */
  rewrite(text: string): void;
  /** Add a step, or change the one with the same id. */
  step(step: Partial<Step> & Pick<Step, "id">): Step;
  finish(status: Exclude<MessageStatus, "streaming">, problem?: string): Message;
}

/** With `meta` the answer can go on after a restart. */
export const startAnswer = (conversationId: string, model: string | null = null, meta: Pick<Meta, "question" | "asked"> = {}, at?: number): Answer =>
  writerFor(addMessage({ conversationId, role: "assistant", content: "", status: "streaming", model, meta, at }));

/** Whoever writes in the same message shares one writer. Two would undo each other's steps. */
const g = globalThis as unknown as { __switchyardWriters?: Map<string, WeakRef<Answer>> };
const writers = (g.__switchyardWriters ??= new Map());

/** An answer that is there already, to show in it what goes on after its end. */
export const answerOf = (message: Message): Answer => writers.get(message.id)?.deref() ?? writerFor(message);

/** With everything that was written until now. What is saved can be a moment behind, and a page that loads it would miss that moment. */
export function asWritten(message: Message): Message {
  const now = writers.get(message.id)?.deref()?.message;
  return now ? structuredClone(now) : message;
}

function writerFor(message: Message): Answer {
  const { conversationId } = message;
  let timer: NodeJS.Timeout | undefined;
  const save = () => {
    clearTimeout(timer);
    timer = undefined;
    // From the answer itself: whatever waits to be saved holds on to it, and a page that loads it meanwhile finds it there (asWritten).
    const { id, content, steps, status, problem, finishedAt } = answer.message;
    try {
      run(
        "UPDATE messages SET content = ?, steps = ?, status = ?, meta = json_patch(meta, ?), finished_at = ? WHERE id = ?",
        content, JSON.stringify(steps), status, JSON.stringify({ problem, ...(finishedAt ? { asked: null } : {}) }), finishedAt, id,
      );
    } catch (error) {
      // Whoever reads along still hears all of it, and its end.
      console.error("[assistant] could not save an answer:", error instanceof Error ? error.message : error);
      timer = setTimeout(save, SAVE_AGAIN_MS);
    }
  };
  // After the end little happens, and whoever reads it then has to find all of it.
  const saveSoon = () => { if (message.status === "streaming") timer ??= setTimeout(save, SAVE_EVERY_MS); else save(); };
  const answer: Answer = {
    id: message.id,
    message,
    write(text) {
      if (!text || message.status !== "streaming") return;
      publish({ type: "delta", conversationId, messageId: message.id, at: message.content.length, text });
      message.content += text;
      saveSoon();
    },
    rewrite(text) {
      if (message.status !== "streaming" || text === message.content) return;
      message.content = text;
      publish({ type: "message", message: structuredClone(message) });
      saveSoon();
    },
    step(change) {
      const known = message.steps.find((step) => step.id === change.id);
      const step: Step = { title: "Working", state: "running", startedAt: Date.now(), ms: null, ...known, ...change };
      if (step.state !== "running" && step.state !== "waiting" && step.ms === null) step.ms = Date.now() - step.startedAt;
      const isNews = known?.state !== step.state;
      if (known) Object.assign(known, step);
      else message.steps.push(step);
      publish({ type: "step", conversationId, messageId: message.id, step: { ...step } });
      // After a crash the engine can tell its words again, but not what was done or what waits for the owner.
      if (isNews) save(); else saveSoon();
      return step;
    },
    finish(status, problem) {
      if (message.status !== "streaming") return message;
      message.status = status;
      message.finishedAt = Date.now();
      if (problem) message.problem = problem;
      // Nothing keeps running after the end, except its helpers: they say themselves when they are back.
      for (const step of message.steps) {
        if (step.state !== "running" || step.helper) continue;
        Object.assign(step, { state: status === "done" ? "done" : "failed", ms: message.finishedAt - step.startedAt });
      }
      save();
      publish({ type: "message", message: structuredClone(message) });
      changed(conversationId);
      return message;
    },
  };
  for (const [id, writer] of writers) if (!writer.deref()) writers.delete(id);
  writers.set(message.id, new WeakRef(answer));
  return answer;
}

const CUT_OFF = { state: "failed", detail: "Cut off: Switchyard was restarted" } as const;

/** Answers that were being written when Switchyard was restarted, oldest first. */
export function openAnswers(): { answer: Answer; question: string; asked: Asked | null }[] {
  return all<MessageRow>("SELECT * FROM messages WHERE status = 'streaming' ORDER BY id").map((row) => {
    const { question = row.id, asked = null } = metaOf(row);
    const message = toMessage(row);
    for (const step of message.steps) {
      if (step.ours && step.state === "running") Object.assign(step, { ...CUT_OFF, ms: Date.now() - step.startedAt });
    }
    return { answer: writerFor(message), question, asked };
  });
}

/**
 * Helpers that were at work when Switchyard was restarted. Only the engine knows
 * whether they still are, so nothing is shown as running until it says so.
 */
export function lostHelpers(): { id: string; answer: Answer }[] {
  return all<MessageRow>(`SELECT * FROM messages WHERE steps LIKE '%"helper":%' ORDER BY id`).flatMap((row) => {
    const answer = answerOf(toMessage(row));
    const open = answer.message.steps.filter(({ helper, state }) => helper && state === "running");
    return open.flatMap(({ id, helper, title }) => {
      answer.step({ id, ...(id === helper ? { state: "failed", title: helperStep(goalOf(title), "lost") } : CUT_OFF) });
      return id === helper ? [{ id, answer }] : [];
    });
  });
}

/** Conversations of the last day that the engine knows. Something may have come of them while nobody listened. */
export const recentTalks = (): string[] =>
  all<{ id: string }>("SELECT id FROM conversations WHERE engine_ref IS NOT NULL AND updated_at > ? ORDER BY updated_at DESC", Date.now() - 86_400_000).map(({ id }) => id);

/** Where a page said something under this name, within the last day. Undefined: that hasn't arrived. `isAsked`: the assistant has it, too. */
export function sentAs(name: string): { conversationId: string; isAsked: boolean } | undefined {
  const row = one<{ id: string; conversationId: string }>(
    "SELECT id, conversation_id AS conversationId FROM messages WHERE id > ? AND role = 'owner' AND json_extract(meta, '$.sent') = ?", pastId("msg", Date.now() - 86_400_000, ""), name,
  );
  return row && { conversationId: row.conversationId, isAsked: listMessages(row.conversationId, 1)[0].id > row.id };
}

/** Something with this name was told here already. */
export const isTold = (conversationId: string, question: string): boolean =>
  one("SELECT 1 FROM messages WHERE conversation_id = ? AND json_extract(meta, '$.question') = ?", conversationId, question) !== undefined;

// ---- what the owner has stopped -----------------------------------------------------------------------------------

/** It stands in the notebook until the engine has heard it: a restart doesn't make it go away. */
export function noteStop(conversationId: string): void {
  run("UPDATE messages SET meta = json_set(meta, '$.stop', 0) WHERE id = (SELECT id FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY id DESC LIMIT 1)", conversationId);
}

/** The engine has heard it. `jobs`: what was at work then, or had just ended. */
export function stopHeard(conversationId: string, jobs: string[]): void {
  run("UPDATE messages SET meta = json_patch(meta, ?) WHERE conversation_id = ? AND json_extract(meta, '$.stop') = 0", JSON.stringify({ stop: Date.now(), jobs }), conversationId);
}

/** Where the engine hasn't heard it yet. */
export const openStops = (): string[] =>
  all<{ id: string }>("SELECT DISTINCT conversation_id AS id FROM messages WHERE json_extract(meta, '$.stop') = 0").map(({ id }) => id);

/** What was begun here before `at`, and what comes of these `jobs`, nobody wants any more. */
export function stopsOf(conversationId: string): { at: number; jobs: string[] } {
  const stops = all<Pick<MessageRow, "meta">>("SELECT meta FROM messages WHERE conversation_id = ? AND json_extract(meta, '$.stop') IS NOT NULL", conversationId).map(metaOf);
  return { at: Math.max(0, ...stops.map(({ stop }) => stop || Date.now())), jobs: stops.flatMap(({ jobs }) => jobs ?? []) };
}
