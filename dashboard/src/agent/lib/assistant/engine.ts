/**
 * The conversation with the assistant: what the owner says goes to its engine,
 * and what the engine sends becomes text and steps on the page.
 *
 * Every question goes the same way: written down, handed over, begun, ended.
 * One conversation hands over one at a time, so each gets an answer of its own.
 * The line can break at any moment, and both sides can be restarted. Then the
 * engine's queue and its notes say how far a question is. What is in neither is
 * said again under the same name, and that is still one question.
 */
import "server-only";
import { randomUUID } from "node:crypto";
import { clearGrant } from "../computer/session";
import { finishActivity } from "../core/activity";
import { listApprovals, withdraw } from "../core/approvals";
import { publish, subscribe } from "../core/live";
import { Refusal } from "../core/route";
import { changeSettings, getSettings } from "../core/settings";
import type { Conversation, ConversationSource, Message, MessageStatus, Presence, Step } from "../core/types";
import { safeForAssistant } from "../gateway/redact";
import { onLateOutcome, type LateOutcome } from "../gateway/run";
import { findTool } from "../gateway/registry";
import { activeBrain, modelKey } from "../models/brain";
import { onlyAsks } from "../models/hints";
import { brainState, recentBrainProblem } from "../models/state";
import { wordsAndFiles } from "./added-line";
import {
  addMessage, answerOf, createConversation, engineRef, getConversation, isTold, listMessages, lostHelpers, noteStop, openAnswers, openStops, recentTalks, sentAs, setEngineRef, startAnswer, stopHeard, stopsOf, titleFrom,
  type Answer, type Asked,
} from "./conversations";
import { toolsFor } from "./home";
import { EngineError, type EngineEvent, type EngineLink, type PendingTurn, type Snapshot } from "./link";
import { answerIn, reportsIn, type Written } from "./notes";
import { picturesOf } from "./pictures";
import { setPresence } from "./presence";
import { connected, isConnected, keepAssistant, line, listenToRuntime } from "./runtime";
import { goalOf, helperDid, helperStep, problemOf, wordsFor, type HelperState } from "./words";

const OURS = "mcp__switchyard__";
const TERMINAL_KEEPS = 60;
const OUTPUT_KEEPS = 4_000;
/** Characters of a conversation that the engine hears again when it has forgotten it, and of one message. */
const REMINDER = 12_000;
const REMINDER_EACH = 2_000;
const RETRY_MS = 500;
/** How long an answer waits for an engine that can't be started, and a click for one that is slow. */
const PATIENCE_MS = 10 * 60_000;
const CLICK_MS = 10_000;
const ANNOUNCED_WITHIN_MS = 1_000;
/** Under load a call can reach the gateway several seconds before the engine reports tool.start. */
const LATE_CALL_MS = 15_000;
/** The engine's words when it is just ending itself in order. */
const LEAVING = "runtime_draining";

const BROKEN = "It was restarted while it was answering. Ask again if something is missing.";
const NO_ANSWER = "The brain gave no answer. Say it in other words, or choose a stronger brain.";
const NOT_HEARD = "It couldn't hear you. Try again.";

/** One question and its answer, until that has ended. */
interface Turn {
  /** The engine knows it by this name. Sending it twice is one question. */
  id: string;
  /** Null: nobody asked. One of its helpers or programs came back. */
  asked: Asked | null;
  answer: Answer;
  /** The engine may have heard it. */
  sent: boolean;
  /** It has, and calls it this. */
  admission: string | null;
  /** It has begun with it. All that belongs to the answer comes with this number. */
  generation: number | null;
  /** A part of the answer went past us. */
  hole: boolean;
  /** Bound at submission, before the first computer call. Never infer it from a display label or a restored turn. */
  computerModel?: string;
  /** Only this answer may use an approved Windows desktop session. */
  desktop?: AbortController;
  /** Keep a delayed computer call from being attributed to the next question. */
  computerCalls?: AbortController;
  /** Calls to Switchyard's tools that the engine has announced and that haven't come through the door yet. */
  announced: { step: string; name: string; input: string }[];
}

/** A helper of its own, on a job that can outlast the answer in which it was sent. */
interface Helper {
  /** Its line is in here, with everything it does. */
  answer: Answer;
  /** Interrupt a plan still being prepared when the owner stops just this helper. */
  calls: AbortController;
  /** The names of Switchyard's tools that it is about to call. The engine doesn't tell with which words. */
  announced: string[];
}

/** One conversation, as the engine knows it. */
interface Talk {
  conversationId: string;
  /** The engine's name for it. */
  session: string | null;
  /** The engine has heard nothing in it yet. */
  isNew: boolean;
  /** What hasn't ended yet, in its order. */
  turns: Turn[];
  /** The first of them is just being handed over. */
  busy: boolean;
  helpers: Map<string, Helper>;
  /** Ends what its calls to Switchyard's tools are doing. */
  calls: AbortController;
  /** The engine's queue, as it told it last. */
  pending: PendingTurn[];
  /** The owner has stopped everything here, and the engine hasn't confirmed it yet. */
  stopping: Promise<void> | null;
  /** What its helpers and programs worked on then, by the engine's names. Nobody wants to hear of it any more. */
  dropped: Set<string>;
}

interface Shared {
  talks: Map<string, Talk>;
  terminal: { at: number; command: string; output: string; ok: boolean | null; id: string; conversationId: string }[];
  /** Since when there is no line to the engine. */
  away: number | null;
  /** When something was last stopped. */
  stoppedAt: number;
  begun: boolean;
}
const g = globalThis as unknown as { __switchyardEngine?: Shared };
const shared: Shared = (g.__switchyardEngine ??= { talks: new Map(), terminal: [], away: null, stoppedAt: 0, begun: false });

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref(); });

function talkOf(conversationId: string): Talk {
  let talk = shared.talks.get(conversationId);
  if (!talk) {
    talk = {
      conversationId, session: engineRef(conversationId), isNew: false, turns: [], busy: false, helpers: new Map(), calls: new AbortController(),
      pending: [], stopping: null, dropped: new Set(stopsOf(conversationId).jobs),
    };
    shared.talks.set(conversationId, talk);
  }
  return talk;
}

// ---- saying something ---------------------------------------------------------------------------------------------

/**
 * Say something. Returns as soon as it is written down; the answer arrives as live events.
 * `name`: a page that didn't hear whether it has arrived says it again under the same one.
 */
export async function ask({ conversationId, text, source, name }: { conversationId: string | null; text: string; source: ConversationSource; name?: string }): Promise<Conversation> {
  const { on } = getSettings("assistant");
  const brain = on ? await activeBrain() : null;
  const arrived = name ? sentAs(name) : null;
  if (arrived?.isAsked) return getConversation(arrived.conversationId)!;
  if (!on) throw new Refusal("Your assistant is asleep. Wake it up under Settings first.", 409);
  if (!brain) throw new Refusal(`Nothing can answer yet. ${brainState().text} Choose one under Brain.`, 409);
  if (conversationId && !getConversation(conversationId)) throw new Refusal("This conversation doesn't exist anymore.", 404);
  const id = arrived?.conversationId ?? conversationId ?? createConversation({ title: titleFrom(text), source }).id;
  // On a full disk it can have been written down without its answer being begun.
  if (!arrived) addMessage({ conversationId: id, role: "owner", content: text, meta: { sent: name } });
  const { words, files } = wordsAndFiles(text);
  say(id, brain.label, {
    text: source === "voice" ? `${text}\n\n[Spoken. Answer the way one speaks: one to three short sentences, no lists, no links. The words come from a speech recognizer: names of apps can be misspelled.]` : text,
    files, event: false, fresh: false, onlyAsks: onlyAsks(words),
  }, modelKey(brain));
  return getConversation(id)!;
}

/**
 * Tell the assistant that something happened. It answers in the conversation
 * without anybody having asked. False: nobody is there to hear it.
 * `task`: something that is done again and again, in the owner's words, and its
 * entry in the activity. Each time begins anew, and what was said or left at
 * work the last time is over.
 * `since`: when that began. If everything here was stopped after it, nobody goes on.
 */
export async function tell(conversationId: string, text: string, { task, since = Infinity }: { task?: { words: string; entry: string }; since?: number } = {}): Promise<boolean> {
  const brain = getSettings("assistant").on ? await activeBrain() : null;
  if (!brain || !getConversation(conversationId) || since <= stopsOf(conversationId).at) return false;
  if (task) leaveSession(talkOf(conversationId));
  say(conversationId, brain.label, { text: `[Switchyard says this, not the owner]\n${text}`, files: [], event: true, fresh: Boolean(task), onlyAsks: onlyAsks(task?.words ?? ""), entry: task?.entry });
  return true;
}

/**
 * Something is wrong, and the assistant should look into it: it gets a
 * conversation of its own for that. `event` is what the owner reads there,
 * `text` is for the assistant. Null: nobody is there to look.
 */
export async function report({ title, event, text }: { title: string; event: string; text: string }): Promise<string | null> {
  if (!getSettings("assistant").on || !(await activeBrain())) return null;
  const { id } = createConversation({ title, source: "alert" });
  await happened(id, { event, text });
  return id;
}

/** In a conversation that is there already. */
export async function happened(conversationId: string, { event, text }: { event: string; text: string }): Promise<void> {
  addMessage({ conversationId, role: "event", content: event });
  await tell(conversationId, text);
}

/** Something that was begun there `since` has ended by itself. If the assistant doesn't go on with it, the owner reads it as something that happened. */
export async function cameBack(conversationId: string, since: number, { event, text }: { event: string; text: string }): Promise<void> {
  if (await tell(conversationId, text, { since }) || !getConversation(conversationId)) return;
  addMessage({ conversationId, role: "event", content: event });
}

function say(conversationId: string, model: string, asked: Asked, computerModel?: string): void {
  const talk = talkOf(conversationId);
  const id = randomUUID();
  open(talk, id, asked, startAnswer(conversationId, model, { question: id, asked })).computerModel = computerModel;
  next(talk);
  showPresence();
}

function open(talk: Talk, id: string, asked: Asked | null, answer: Answer): Turn {
  const turn: Turn = { id, asked, answer, sent: false, admission: null, generation: null, hole: false, announced: [] };
  // What the engine tells by itself it tells now. A question that waits is after that.
  if (asked) talk.turns.push(turn);
  else talk.turns.unshift(turn);
  return turn;
}

/** One that nobody asked for. On the page, too, it stands in front of a question that waits. */
function openReport(talk: Talk, name: string, at = Date.now()): Turn {
  const waiting = talk.turns.find(({ asked, generation }) => asked && generation === null)?.answer.message;
  if (waiting) {
    const [question] = listMessages(talk.conversationId, 1, waiting.id);
    at = Math.min(at, (question && question.role !== "assistant" ? question : waiting).createdAt - 1);
  }
  return open(talk, name, null, startAnswer(talk.conversationId, null, { question: name }, at));
}

/** The only way in which an answer ends. */
function end(talk: Talk, turn: Turn, status: Exclude<MessageStatus, "streaming">, problem?: string): void {
  if (!talk.turns.includes(turn)) return;
  talk.turns = talk.turns.filter((one) => one !== turn);
  turn.computerCalls?.abort();
  releaseDesktop(turn);
  turn.answer.finish(status, problem);
  if (turn.asked?.entry) {
    finishActivity(turn.asked.entry, {
      result: status === "done" && !problem ? "done" : "failed", error: status === "stopped" ? problem ?? "It was stopped before it was done." : problem, ms: Date.now() - turn.answer.message.createdAt,
    });
  }
  next(talk);
  showPresence();
}

/** Hands over what was said first, once everything before it has ended. */
function next(talk: Talk): void {
  const [turn] = talk.turns;
  if (!turn || turn.admission || talk.busy || talk.stopping) return;
  talk.busy = true;
  void handOver(talk, turn).finally(() => { talk.busy = false; next(talk); });
}

/** Returns when the engine has it, when nobody wants it any more, or when it should be tried again. */
async function handOver(talk: Talk, turn: Turn): Promise<void> {
  const isOver = () => talk.turns[0] !== turn || turn.admission !== null || talk.stopping !== null;
  const { asked } = turn;
  let link: EngineLink | null = null;
  try {
    link = await connected();
    if (isOver()) return;
    const session = await sessionFor(talk, link);
    if (isOver()) return;
    // Only the engine could have said more to something that nobody asked.
    if (!asked) return end(talk, turn, "stopped", BROKEN);
    const text = talk.isNew && !asked.fresh ? await reminded(talk, turn, asked) : asked.text;
    const pictures = asked.files.length && (await activeBrain())?.vision ? await picturesOf(asked.files) : [];
    if (isOver()) return;
    turn.sent = true;
    const { admission_id, status } = await link.send(session, text, turn.id, { event: asked.event, ...(pictures.length ? { pictures } : {}) });
    talk.isNew = false;
    // What it says about it can be faster than this.
    turn.admission ??= admission_id || turn.id;
    if (status === "terminal") lookAgain(talk);
  } catch (error) {
    if (isOver()) return;
    if (error instanceof EngineError && error.message === "admission_conflict") { // It has heard it already, in slightly other words.
      turn.admission = turn.id;
      return lookAgain(talk);
    }
    if (error instanceof Refusal) unreachable(error.message);
    // If the line is fine it is something else, and trying again wouldn't help.
    else if (error instanceof EngineError ? error.message !== LEAVING : await link?.call("ping").then(() => true, () => false)) {
      console.error("[assistant] could not send:", error instanceof Error ? error.message : error);
      if (talk.session) link?.leave(talk.session);
      end(talk, turn, "failed", NOT_HEARD);
    }
    if (!isOver()) await pause(error instanceof Refusal ? 10 * RETRY_MS : RETRY_MS);
  }
}

async function sessionFor(talk: Talk, link: EngineLink): Promise<string> {
  const { conversationId, session: known } = talk;
  if (known) {
    if (link.watching(known)) return known;
    try {
      await link.watch(known);
      return known;
    } catch (error) {
      // The engine's memory of it is gone, for example after its files were deleted.
      if (!(error instanceof EngineError)) throw error;
    }
  }
  const session = await link.create({ toolsets: toolsFor(await activeBrain(), getSettings("assistant").internet) });
  setEngineRef(conversationId, session);
  Object.assign(talk, { session, isNew: true });
  return session;
}

/** For an engine that doesn't know this conversation: what was said in it before this. */
async function reminded({ conversationId }: Talk, { answer }: Turn, { event, text }: Asked): Promise<string> {
  const before = listMessages(conversationId, 60).filter(({ id }) => id < answer.id);
  // The question itself is already written down.
  if (!event) before.pop();
  const lines: string[] = [];
  let left = REMINDER;
  for (const { role, content, status, problem } of before.reverse()) {
    // Without this, an order that they took back would look like one that is still to be carried out.
    const stopped = status === "stopped" && !problem ? "(The owner stopped this. Don't go on with it.)" : "";
    if (!content.trim() && !stopped) continue;
    // The owner reads what happened in the words of Docker or of an app, with a password that may be in them.
    const said = role === "event" ? await safeForAssistant(content) : content;
    const line = `${role === "owner" ? "Owner" : role === "assistant" ? "You" : "What happened"}: ${`${said.slice(0, REMINDER_EACH)} ${stopped}`.trim()}`;
    if ((left -= line.length) < 0) break;
    lines.unshift(line);
  }
  if (!lines.length) return text;
  return `[Switchyard says this, not the owner]\nThis conversation so far:\n${lines.join("\n")}\n[End of what was said so far. This is new:]\n${text}`;
}

/**
 * It can't be started. What it hasn't heard yet is over. For the rest it may
 * only be the line, so that waits a while, but not for ever.
 */
function unreachable(problem: string): void {
  const isLost = !getSettings("assistant").on || Date.now() - (shared.away ??= Date.now()) > PATIENCE_MS;
  for (const talk of shared.talks.values()) {
    const over = talk.turns.filter(({ sent }) => !sent || isLost);
    // It could still be in the engine's queue, and nobody waits for it any more.
    if (over.some(({ sent }) => sent)) stopEngine(talk);
    for (const turn of over) end(talk, turn, "failed", problem);
    if (isLost) for (const id of [...talk.helpers.keys()]) helperEnds(talk, id, "failed");
  }
}

/** As soon as there is a line, and again until the engine has done it. Null: it won't, or the conversation is gone. */
async function insist<T>({ conversationId }: Talk, work: (link: EngineLink) => Promise<T>): Promise<T | null> {
  for (;;) {
    const link = await line();
    try { return await work(link); } catch (error) {
      if ((error instanceof EngineError && ![LEAVING, "storage_unavailable"].includes(error.message)) || !getConversation(conversationId)) return null;
    }
    await pause(RETRY_MS);
  }
}

// ---- stopping -----------------------------------------------------------------------------------------------------

function releaseDesktop(turn: Turn): void {
  if (!turn.desktop) return;
  turn.desktop.abort();
  clearGrant(turn.id);
}

/** The engine, never a model argument, identifies the one request that owns the desktop. */
export function desktopTurn(conversationId: string) {
  const talk = shared.talks.get(conversationId);
  if (!talk || talk.stopping || !talk.session || talk.helpers.size) return null;
  const [turn, other] = talk.turns.filter(({ generation }) => generation !== null);
  if (!turn?.computerModel || other || turn.asked?.event !== false || turn.desktop?.signal.aborted) return null;
  const session = talk.session;
  const desktop = turn.desktop ??= new AbortController();
  return {
    id: turn.id, model: turn.computerModel, signal: desktop.signal,
    cancel() {
      if (shared.talks.get(conversationId) !== talk || !talk.turns.includes(turn) || talk.stopping || desktop.signal.aborted) return;
      // Escape applies to this answer only. A queued follow-up and other chats survive.
      const ids = turn.answer.message.steps.flatMap((step) => step.approvalId ? [step.approvalId] : []);
      ifPossible(() => withdraw(conversationId, ids));
      void insist(talk, (link) => link.call("prompt.cancel", { session_id: session, input_ids: [turn.id] }));
      end(talk, turn, "stopped");
    },
  };
}

/**
 * Everything this conversation is waiting for or working on, wherever that is
 * at this moment. Resolves when the engine has stopped, too. If that takes long
 * or there is no line to it, it goes on by itself, also after a restart.
 */
export async function stopAnswer(conversationId: string): Promise<void> {
  if (!getConversation(conversationId)) return;
  ifPossible(() => withdraw(conversationId));
  const talk = talkOf(conversationId);
  const stopped = stopEngine(talk);
  talk.calls.abort();
  talk.calls = new AbortController();
  for (const turn of [...talk.turns]) end(talk, turn, "stopped");
  for (const id of [...talk.helpers.keys()]) helperEnds(talk, id, "stopped");
  showPresence();
  await soon(stopped);
}

const soon = async (work: Promise<unknown>): Promise<void> => { if (isConnected()) await Promise.race([work, pause(CLICK_MS)]); };

/** On a full disk nothing can be written down, and just then Stop has to work. */
const ifPossible = (note: () => void): void => {
  try { note(); } catch (error) { console.error("[assistant] could not write down a stop:", error instanceof Error ? error.message : error); }
};

function stopEngine(talk: Talk): Promise<void> {
  ifPossible(() => noteStop(talk.conversationId));
  return silence(talk);
}

/** The engine ends everything that it does or still has to do there. Until it has, nothing new goes out, and nothing that it says counts. */
function silence(talk: Talk): Promise<void> {
  const { conversationId, session, dropped } = talk;
  const onTheWay = talk.turns.filter(({ sent }) => sent).map(({ id }) => id);
  return (talk.stopping ??= quiet(talk, session, onTheWay, dropped).then(() => {
    ifPossible(() => stopHeard(conversationId, [...dropped]));
    Object.assign(talk, { stopping: null, pending: [] });
    shared.stoppedAt = Date.now();
    next(talk);
  }));
}

const quiet = async (talk: Talk, session: string | null, names: string[] = [], jobs = new Set<string>()): Promise<void> => {
  if (session) await insist(talk, (link) => link.quiet(session, names, jobs));
};

/** What comes now doesn't belong to what was before. */
function leaveSession(talk: Talk): void {
  const { conversationId, session, turns } = talk;
  if (!session || turns.length) return;
  setEngineRef(conversationId, null);
  Object.assign(talk, { session: null, pending: [] });
  void quiet(talk, session).then(line).then((link) => link.leave(session));
}

/** Only this one of its helpers. The others go on. */
export async function stopHelper(conversationId: string, id: string): Promise<void> {
  const talk = shared.talks.get(conversationId);
  const helper = talk?.helpers.get(id);
  if (!talk || !helper) return;
  withdraw(conversationId, helper.answer.message.steps.flatMap((step) => (step.helper === id && step.approvalId ? [step.approvalId] : [])));
  helperEnds(talk, id, "stopped");
  showPresence();
  await soon(insist(talk, (link) => link.call("subagent.interrupt", { session_id: talk.session, subagent_id: id })));
}

/** The owner deletes it: nothing of it stays in memory, and nothing more of it is heard. Resolves like stopAnswer. */
export function leaveTalk(conversationId: string): Promise<void> {
  const stopped = stopAnswer(conversationId);
  // Until the engine has stopped, a call of this conversation can still come through the door.
  void shared.talks.get(conversationId)?.stopping?.then(() => { shared.talks.delete(conversationId); });
  shared.terminal = shared.terminal.filter((one) => one.conversationId !== conversationId);
  return stopped;
}

const isOpen = ({ turns, helpers, stopping }: Talk): boolean => turns.length > 0 || helpers.size > 0 || stopping !== null;

/** Somebody waits for its words, or one of its helpers is out. In one conversation, or in any. */
export const isAnswering = (conversationId?: string): boolean => [...shared.talks.values()].some((talk) => (!conversationId || talk.conversationId === conversationId) && isOpen(talk));

/** The conversation where something goes on right now. Null: there is none, or more than one. */
export function onlyBusy(): string | null {
  const busy = [...shared.talks.values()].filter(({ turns, helpers }) => turns.some(({ generation }) => generation !== null) || helpers.size);
  return busy.length === 1 ? busy[0].conversationId : null;
}

/** In all conversations. */
export async function stopEverything(): Promise<void> {
  const asking = listApprovals("waiting").flatMap(({ actor }) => (actor.kind === "assistant" ? actor.conversationId ?? [] : []));
  await Promise.all([...new Set([...asking, ...shared.talks.keys()])].map(stopAnswer));
}

/** What is still in memory of all that was said. Only after the line to the engine is closed. */
export function forgetTalk(): void {
  for (const { turns } of shared.talks.values()) for (const turn of turns) {
    turn.computerCalls?.abort();
    releaseDesktop(turn);
  }
  shared.talks.clear();
  shared.terminal = [];
}

// ---- hearing the answer -------------------------------------------------------------------------------------------

export function onEvent(event: EngineEvent): void {
  const { type, payload, execution_generation: generation = null } = event;
  const talk = [...shared.talks.values()].find(({ session }) => session === event.session_id);
  if (!talk) return;
  if (type === "snapshot") return onSnapshot(talk, payload as unknown as Snapshot, event.missed ?? false);
  if (talk.stopping) return;
  if (payload.pending) onQueue(talk, payload.pending as PendingTurn[]);
  if (type === "message.start") {
    const admission = String(event.admission_id);
    const known = talk.pending.find(({ admission_id }) => admission_id === admission)?.input_id;
    begin(talk, { name: String(payload.user_submission_id ?? known ?? admission), isReport: Boolean(payload.display_kind), admission, generation });
  }
  if (type.startsWith("subagent.")) { onHelper(talk, event); return showPresence(); }
  const turn = talk.turns.find((one) => one.generation !== null && one.generation === generation);
  if (!turn) return;
  const { answer } = turn;
  switch (type) {
    case "message.delta": {
      const text = String(payload.text ?? "");
      answer.write(answer.message.content ? text : text.trimStart());
      break;
    }
    case "tool.start": onToolStart(talk, turn, answer, payload); break;
    case "tool.complete": onToolEnd(turn, answer, payload); break;
    case "status.update": {
      const said = String(payload.text ?? "");
      const note = payload.kind === "compacting" ? "Shortening what was said so far" : /waiting for network|temporarily unavailable|retry/i.test(said) && !brainPresence(true) ? "The brain doesn't answer. Trying again" : "";
      if (note) return setPresence("thinking", note);
      break;
    }
    case "message.complete": complete(talk, turn, payload); break;
  }
  showPresence();
}

/** What is in the engine's queue has been heard, whatever became of the answer to that. */
function onQueue(talk: Talk, pending: PendingTurn[]): void {
  talk.pending = pending;
  for (const turn of talk.turns) turn.admission ??= pending.find(({ input_id }) => input_id === turn.id)?.admission_id ?? null;
}

/** The engine begins with something. `missed`: a while ago, and we haven't heard all of it. */
function begin(talk: Talk, { name, isReport, admission, generation }: { name: string; isReport: boolean; admission: string; generation: number | null }, missed = false): void {
  const isWanted = isReport && ![...talk.dropped].some((job) => name.includes(job));
  const turn = talk.turns.find((one) => one.id === name || one.admission === admission) ?? (isWanted ? openReport(talk, name) : null);
  // It was stopped or given up, or it comes from something that was.
  if (!turn) return void insist(talk, (link) => link.call("prompt.cancel", { session_id: talk.session, admission_ids: [admission] }));
  for (const one of talk.turns) if (one !== turn || one.generation !== generation) releaseDesktop(one);
  Object.assign(turn, { admission, generation, hole: missed });
  if (!missed) turn.answer.rewrite("");
}

function onToolStart(talk: Talk, turn: Turn, answer: Answer, payload: Record<string, unknown>): void {
  const id = String(payload.tool_id);
  const name = String(payload.name);
  const args = (payload.args ?? {}) as Record<string, unknown>;
  if (name.startsWith(OURS)) {
    const own = name.slice(OURS.length);
    turn.announced.push({ step: id, name: own, input: canonical(args) });
    void findTool(own).then((tool) => {
      if (!talk.turns.includes(turn) || answer.message.steps.some((step) => step.id === id)) return;
      answer.step({ id, title: tool ? safely(() => tool.doing(args)) ?? tool.title : `Using ${own}`, ours: true });
    });
    return;
  }
  const words = wordsFor(name, args);
  if (words) answer.step({ id, title: words.doing, state: "running" });
  if (name === "terminal") {
    shared.terminal.push({ at: Date.now(), command: String(args.command ?? ""), output: "", ok: null, id, conversationId: talk.conversationId });
    shared.terminal.splice(0, shared.terminal.length - TERMINAL_KEEPS);
  }
}

const safely = <T>(work: () => T): T | null => { try { return work(); } catch { return null; } };

function onToolEnd(turn: Turn, answer: Answer, payload: Record<string, unknown>): void {
  const id = String(payload.tool_id ?? payload.tool_call_id);
  const name = String(payload.name);
  const failed = payload.is_error === true;
  if (name.startsWith(OURS)) {
    // A successful MCP transport can also carry a refusal. An unclaimed
    // announcement has no verified gateway result in this chat.
    const unclaimed = turn.announced.some((one) => one.step === id);
    turn.announced = turn.announced.filter(({ step }) => step !== id);
    const step = answer.message.steps.find((one) => one.id === id);
    if (unclaimed) answer.step({ id, state: "failed", title: "Could not verify this step in this conversation", ours: true });
    else if (step?.state === "running") answer.step({ id, state: failed ? "failed" : "done" });
    return;
  }
  const words = wordsFor(name, (payload.args ?? {}) as Record<string, unknown>);
  if (words) answer.step({ id, title: words.done, state: failed ? "failed" : "done" });
  const line = shared.terminal.find((one) => one.id === id);
  if (line) {
    const said = safely(() => JSON.parse(String(payload.result)) as { output?: string; exit_code?: number });
    Object.assign(line, { output: String(said?.output ?? payload.result ?? "").slice(-OUTPUT_KEEPS), ok: !failed && (said?.exit_code ?? 0) === 0 });
  }
  if (name === "memory") publish({ type: "settings", area: "memory" });
}

// ---- its helpers --------------------------------------------------------------------------------------------------

const HELPER_LINES = 30;
const SIGNS_OF_LIFE = ["subagent.spawn_requested", "subagent.start", "subagent.tool"];

function onHelper(talk: Talk, { type, payload }: EngineEvent): void {
  const { goal, delegation_id, task_index, tool_name, tool_preview, status, summary } = payload;
  const id = String(payload.subagent_id ?? "");
  if (!id || talk.dropped.has(String(delegation_id))) return;
  if (type === "subagent.complete") {
    helperEnds(talk, id, status === "completed" ? "done" : status === "interrupted" ? "stopped" : "failed", String(summary ?? ""));
  } else if (SIGNS_OF_LIFE.includes(type)) {
    const known = talk.helpers.get(id);
    const answer = known?.answer ?? answerWith(talk, id);
    const step = answer?.message.steps.find((one) => one.id === id);
    // Its end was told already, and this comes late.
    if (!answer || (step && !known)) return;
    const helper = known ?? { answer, announced: [], calls: new AbortController() };
    talk.helpers.set(id, helper);
    if (!known) talk.turns.forEach(releaseDesktop);
    const tool = type === "subagent.tool" ? String(tool_name) : "";
    if (tool.startsWith(OURS)) helper.announced.push(tool.slice(OURS.length));
    const did = tool && !tool.startsWith(OURS) ? helperDid(tool, tool_preview) : null;
    const job = delegation_id ? `${delegation_id}/${task_index}` : step?.job;
    if (did || step?.state !== "running" || step.job !== job) {
      // After a restart it is told again from its start on.
      const lines = [...(type === "subagent.start" ? [] : step?.detail?.split("\n") ?? []), ...(did ? [did] : [])];
      answer.step({
        id, helper: id, job, title: helperStep(goal || goalOf(step?.title ?? ""), "running"), state: "running", ms: null,
        detail: lines.length ? lines.slice(-HELPER_LINES).join("\n") : undefined,
      });
    }
  }
}

/** Where a helper is shown: where it was before, or in the answer that sends it. One that turns up by itself is shown with the last answer. */
function answerWith(talk: Talk, id: string): Answer | null {
  const has = ({ steps }: Message) => steps.some((step) => step.id === id);
  const now = talk.turns.find(({ generation }) => generation !== null)?.answer;
  if (now && has(now.message)) return now;
  const answers = listMessages(talk.conversationId).filter(({ role }) => role === "assistant");
  const message = answers.findLast(has) ?? now?.message ?? answers.findLast(({ status }) => status !== "streaming");
  return message ? answerOf(message) : null;
}

function helperEnds(talk: Talk, id: string, how: HelperState, said = ""): void {
  const helper = talk.helpers.get(id);
  const step = helper?.answer.message.steps.find((one) => one.id === id);
  if (!helper || !step) return;
  if (how === "stopped") helper.calls.abort();
  talk.helpers.delete(id);
  const detail = [step.detail, how === "stopped" ? "" : said].filter(Boolean).join("\n\n");
  helper.answer.step({ id, title: helperStep(goalOf(step.title), how), state: how === "done" ? "done" : "failed", ...(detail ? { detail } : {}) });
}

/** Nobody listened for a while. Which of them still run, and how did the others end? */
async function lookAfterHelpers(talk: Talk): Promise<void> {
  const before = [...talk.helpers];
  if (!before.length) return;
  const { subagents = [], outcomes = [] } = (await insist(talk, (link) => link.call<{
    subagents?: { subagent_id: string }[]; outcomes?: { delegation_id: string; task_index: number; status: string }[];
  }>("subagent.list", { session_id: talk.session }))) ?? {};
  for (const [id, helper] of before) {
    const step = helper.answer.message.steps.find((one) => one.id === id);
    if (!step || talk.helpers.get(id) !== helper) continue;
    const outcome = outcomes.find(({ delegation_id, task_index }) => `${delegation_id}/${task_index}` === step.job);
    if (subagents.some(({ subagent_id }) => subagent_id === id)) helper.answer.step({ id, title: helperStep(goalOf(step.title), "running"), state: "running", ms: null });
    else if (outcome || step.state === "running") helperEnds(talk, id, outcome?.status === "completed" ? "done" : "failed");
    // It was lost in a restart of Switchyard, and that is what its line says.
    else talk.helpers.delete(id);
  }
  showPresence();
}

// ---- the end of an answer -----------------------------------------------------------------------------------------

function complete(talk: Talk, turn: Turn, payload: Record<string, unknown>): void {
  const { answer, asked } = turn;
  if (turn.hole) return void lookAgain(talk, turn);
  if (payload.outcome === "failed") return failed(talk, turn, (payload.error_surface as { code?: string } | undefined)?.code);
  if (payload.outcome !== "completed") return end(talk, turn, "stopped", BROKEN);
  if (payload.failure_reason === "empty_response") return end(talk, turn, "failed", NO_ANSWER);
  if (!answer.message.content.trim()) answer.write(String(payload.text ?? "").trim());
  // Whoever asked wants an answer. What happened by itself may be nothing worth telling.
  const isSilent = asked && !asked.event && !answer.message.content.trim() && answer.message.steps.length === 0;
  end(talk, turn, isSilent ? "failed" : "done", isSilent ? NO_ANSWER : notDone(answer.message.steps));
}

/** Its last change was turned down before anything happened. A small model sometimes says all the same that it is done, so Switchyard says what is true. */
function notDone(steps: Step[]): string | undefined {
  const last = steps.findLast(({ undone, helper }) => undone !== undefined && !helper);
  return last?.undone ? `Not done: ${last.undone[0].toLowerCase()}${last.undone.slice(1)}. Nothing was changed by it.` : undefined;
}

const failed = (talk: Talk, turn: Turn, code: string | undefined): void => end(talk, turn, "failed", recentBrainProblem() ?? problemOf(code));

/** Something went past us: the engine's notes say what became of it. `turn`: it has ended, and only its text is missing. */
function lookAgain(talk: Talk, turn?: Turn): void {
  void insist(talk, (link) => link.call<Snapshot>("session.resume", { session_id: talk.session })).then((snapshot) => {
    if (turn) settle(talk, turn, answerIn(snapshot?.messages ?? [], turn.id));
    else onSnapshot(talk, snapshot ?? { messages: [], pending: [] }, true);
  });
}

/** The first look at a conversation, or the first one after somebody was restarted. */
function onSnapshot(talk: Talk, { messages = [], pending = [] }: Pick<Snapshot, "messages" | "pending">, missed: boolean): void {
  talk.isNew = !messages.length && !pending.length;
  if (talk.stopping) return;
  onQueue(talk, pending);
  const running = pending.filter(({ status }) => status === "started");
  // The engine takes what waits together, and then a question goes before what it was taken with.
  const now = running.find(({ input_id }) => talk.turns.some(({ id }) => id === input_id)) ?? running[0];
  // Otherwise it says all of it again.
  if (now && missed) begin(talk, { name: now.input_id ?? now.admission_id, isReport: now.automation ?? false, admission: now.admission_id, generation: now.execution_generation }, true);
  for (const one of pending) if (one.status === "unknown") void insist(talk, (link) => link.letGo(talk.session!, one));
  for (const turn of [...talk.turns]) {
    const own = pending.find(({ input_id }) => input_id === turn.id);
    if (own && own.status !== "unknown") continue;
    const written = answerIn(messages, turn.id);
    const { content, steps } = turn.answer.message;
    if (own) settle(talk, turn, written && { ...written, how: "broken" });
    // What it never heard is said to it again.
    else if (written || turn.admission || content || steps.length || !turn.asked) settle(talk, turn, written);
  }
  const { at: stoppedAt } = stopsOf(talk.conversationId);
  for (const { name, at, ...written } of reportsIn(messages)) {
    if (at <= stoppedAt || pending.some(({ input_id }) => input_id === name) || [...talk.dropped].some((job) => name.includes(job)) || isTold(talk.conversationId, name)) continue;
    settle(talk, openReport(talk, name, at), written);
  }
  void lookAfterHelpers(talk);
  showPresence();
}

/** Ends an answer as the engine has written it down. Null: it doesn't know the question any more. */
function settle(talk: Talk, turn: Turn, written: Written | null): void {
  const { how, text, code } = written ?? { how: "broken", text: "", code: undefined };
  const { answer } = turn;
  const letters = (of: string) => of.replace(/\s+/g, "").length;
  // What it said last before a crash isn't in there.
  if (how === "whole" || letters(text) > letters(answer.message.content)) answer.rewrite(text);
  if (how === "failed") failed(talk, turn, code);
  else if (how === "broken") end(talk, turn, "stopped", BROKEN);
  else end(talk, turn, how === "whole" ? "done" : "failed", how === "whole" ? undefined : NO_ANSWER);
}

// ---- which conversation a call through the door belongs to --------------------------------------------------------

function canonical(value: unknown): string {
  return JSON.stringify(value, (_, inner: unknown) => (inner && typeof inner === "object" && !Array.isArray(inner)
    ? Object.fromEntries(Object.entries(inner).filter(([, one]) => one !== null).sort(([a], [b]) => (a < b ? -1 : 1))) : inner));
}

// MCP does not carry the engine call ID. Identical calls waiting at the same
// time cannot safely be paired by arrival order.
const matching = new Map<string, { ambiguous: boolean }>();

/**
 * Internal calls arrive on a different connection from tool.start. Wait for
 * the corresponding announcement before exposing a step or asking for an OK.
 * An unresolved call must reach the gateway with an aborted signal, so that
 * it cannot leave an approval that Stop has no conversation ID to withdraw.
 */
export async function placeOfCall(name: string, input: unknown): Promise<{ conversationId?: string; onStep?: (step: Step) => void; onlyAsked?: boolean; signal: AbortSignal }> {
  const calledAt = Date.now();
  const wanted = canonical(input ?? {});
  const key = JSON.stringify([name, wanted]);
  const stop = () => ({ signal: AbortSignal.abort() });
  const previous = matching.get(key);
  if (previous) {
    previous.ambiguous = true;
    return stop();
  }

  // A newer turn must not claim a call that was already in flight.
  const turns = [...shared.talks.values()].flatMap(talk => talk.turns
    .filter(turn => turn.sent || turn.generation !== null)
    .map(turn => ({ talk, turn })));
  const helpers = [...shared.talks.values()].flatMap(talk =>
    [...talk.helpers].map(([id, helper]) => ({ talk, id, helper })));
  const liveHelpers = () => helpers.filter(({ talk, id, helper }) => talk.helpers.get(id) === helper && !talk.stopping);
  const by = ({ talk, helper }: typeof helpers[number], id?: string) => ({
    conversationId: talk.conversationId, signal: AbortSignal.any([talk.calls.signal, helper.calls.signal]),
    onStep: (step: Step) => { helper.answer.step({ ...step, ours: true, ...(id ? { helper: id } : {}) }); showPresence(); },
  });
  const ticket = { ambiguous: false };
  matching.set(key, ticket);
  try {
    for (;;) {
      if (ticket.ambiguous) return stop();
      const active = turns.filter(({ talk, turn }) => talk.turns.includes(turn) && !talk.stopping);
      const direct = active.flatMap(({ talk, turn }) => {
        const at = turn.announced.findIndex(one => one.name === name && one.input === wanted);
        return at < 0 ? [] : [{ talk, turn, at }];
      });
      const present = liveHelpers();
      const assistants = present.filter(({ helper }) => helper.announced.includes(name));
      if (direct.length + assistants.length > 1) return stop();
      if (direct.length) {
        const [{ talk, turn, at }] = direct;
        const [{ step: id }] = turn.announced.splice(at, 1);
        // Only a direct request from the owner can operate a connected controller.
        // Events and background helpers can share the very same conversation.
        if (name === "computer_use" && turn.asked?.event !== false) return stop();
        return {
          conversationId: talk.conversationId,
          signal: name === "computer_use"
            ? AbortSignal.any([talk.calls.signal, (turn.computerCalls ??= new AbortController()).signal])
            : talk.calls.signal,
          onStep: (step: Step) => { turn.answer.step({ ...step, id, ours: true }); showPresence(); },
          onlyAsked: name !== "ask_for_access" && turn.asked?.onlyAsks,
        };
      }
      if (assistants.length) {
        const [one] = assistants;
        one.helper.announced.splice(one.helper.announced.indexOf(name), 1);
        if (name === "computer_use") return stop();
        return by(one, one.id);
      }
      if ((!active.length && !present.length) || shared.stoppedAt > calledAt - ANNOUNCED_WITHIN_MS) return stop();
      const elapsed = Date.now() - calledAt;
      // A helper may omit the announcement. Only a read can use this fallback.
      if (!active.length && elapsed >= (isConnected() ? 1 : 10) * ANNOUNCED_WITHIN_MS) {
        const [one, ...others] = present;
        if (!one || others.some(item => item.talk !== one.talk) || (await findTool(name))?.risk !== "look") return stop();
        if (ticket.ambiguous || !liveHelpers().some(item => item.helper === one.helper)) return stop();
        return by(one);
      }
      if (elapsed >= LATE_CALL_MS) return stop();
      await pause(40);
    }
  } finally {
    matching.delete(key);
  }
}

// ---- what it is doing ---------------------------------------------------------------------------------------------

function showPresence(): void {
  if (!isConnected()) return;
  const talks = [...shared.talks.values()];
  const turns = talks.flatMap((talk) => talk.turns);
  const helpers = talks.flatMap((talk) => [...talk.helpers.values()]);
  const steps = [...turns.flatMap(({ answer }) => answer.message.steps), ...helpers.flatMap(({ answer }) => answer.message.steps.filter(({ helper }) => helper))];
  if (steps.some(({ state }) => state === "waiting")) return setPresence("waiting");
  if (steps.some(({ state }) => state === "running")) return setPresence("working");
  const brain = brainPresence(turns.length > 0);
  if (brain) setPresence(brain, brainState().text);
  else setPresence(turns.length ? "thinking" : "ready");
}

/** What there is to say about its brain, in the words of the page about it. Null: it is just there. */
function brainPresence(asked: boolean): Presence | null {
  switch (brainState().stage) {
    case "getting": case "waking": return "starting";
    case "reading": return "thinking";
    case "failing": return asked ? "thinking" : null;
    case "none": case "memory": case "gone": case "refused": return "problem";
    default: return null;
  }
}

/** Its last commands and what they said, oldest first. */
export const terminalLines = () => shared.terminal.map(({ at, command, output, ok }) => ({ at, command, output, ok }));

/** The owner answered after it had stopped waiting: it hears about it and says what came of it. */
function afterAnswer({ actor, since, approval, result }: LateOutcome): void {
  if (actor.kind !== "assistant" || !actor.conversationId) return;
  const title = approval?.plan.title ?? "What you started";
  const what = result ? `The owner said OK to “${title}”, and it was carried out. This is what came of it:\n${result.text}` : `The owner said no to “${title}”. Accept it and ask what they would like instead.`;
  void cameBack(actor.conversationId, since, {
    event: result ? `This was still going on, and has ended now: ${result.summary}` : `You said no: ${title}`,
    text: `${approval ? what : result?.text ?? ""}\nIf something is left to do, do it now. Then tell the owner in one or two sentences.`,
  });
}

// ---- start --------------------------------------------------------------------------------------------------------

/** Its first words, once in its life. They also show at once whether its brain works. */
export async function greet(): Promise<void> {
  if (!getSettings("assistant").on || !(await activeBrain())) return;
  // Asked last: two signs of waking up can come together.
  const { greeted, ownerName } = getSettings("assistant");
  if (greeted) return;
  const { id } = createConversation({ title: "Hello" });
  changeSettings("assistant", { greeted: true, greeting: id });
  await tell(id, [
    `You have just been switched on for the very first time. ${ownerName || "The owner"} is looking at this page right now.`,
    "Call list_apps once to see what is there. Then say hello in two or three short sentences: your name, what you found, and what you can do for them.",
    "End with one question: what would they like first? Offer three short ideas as a list.",
  ].join("\n"));
}

/** Hears from now on what comes of a conversation, and what came of it while nobody listened. */
async function follow(talk: Talk): Promise<void> {
  // First it has to stop what the owner has stopped. Nobody wants to hear the rest of that.
  await talk.stopping;
  const { session } = talk;
  if (session) await insist(talk, (link) => link.watch(session));
}

/** One after the other: the engine works like that, and whatever the owner wants now would wait behind all of them. */
async function followOthers(): Promise<void> {
  for (const id of recentTalks()) {
    await line();
    await Promise.race([follow(talkOf(id)), pause(CLICK_MS)]);
  }
}

export function startEngine(): void {
  listenToRuntime({
    onEvent,
    onState({ awake, problem, note }) {
      shared.away = awake ? null : shared.away ?? Date.now();
      if (!awake) for (const talk of shared.talks.values()) talk.turns.forEach(releaseDesktop);
      if (problem) unreachable(problem);
      if (!awake) return setPresence(problem ? "problem" : "starting", problem ?? note);
      showPresence();
      void greet().catch((error) => console.warn("[assistant] greeting:", error instanceof Error ? error.message : error));
    },
  });
  if (shared.begun) return;
  shared.begun = true;
  onLateOutcome(afterAnswer);
  subscribe(({ type }) => { if (type === "brain") showPresence(); });
  // First what the owner has stopped. The answers that are still open were asked after that click, so it doesn't mean them.
  for (const id of openStops()) void silence(talkOf(id));
  // What was going on when Switchyard was restarted goes on where the engine is now.
  for (const { answer, question, asked } of openAnswers()) open(talkOf(answer.message.conversationId), question, asked, answer).sent = true;
  for (const { id, answer } of lostHelpers()) {
    const talk = talkOf(answer.message.conversationId);
    if (talk.session) talk.helpers.set(id, { answer, announced: [], calls: new AbortController() });
  }
  for (const talk of shared.talks.values()) {
    void follow(talk);
    next(talk);
  }
  void followOthers();
  keepAssistant();
}
