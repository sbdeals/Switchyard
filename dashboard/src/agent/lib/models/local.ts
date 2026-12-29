/**
 * The life of the model on this computer. It is loaded and reads its
 * instructions before anybody asks, it can run out of memory or disappear,
 * and it comes back by itself wherever that can work.
 */
import "server-only";
import { Refusal } from "../core/route";
import { getSettings } from "../core/settings";
import { asBrain, chosenBrain } from "./brain";
import { endedForMemory, engineUse } from "./box";
import { gigabytes, needsOf } from "./catalog";
import { ENGINES, modelOf, NoMemory } from "./engines";
import { firstWords, switchyardTools, type FirstWords } from "./first-words";
import { lookAtMachine } from "./machine";
import { say, usesTool } from "./say";
import { howItIs, life, questionsOnTheirWay, timeLeft } from "./state";
import type { Chosen } from "./types";

interface Shared {
  /** One thing at a time happens to the engine. */
  line: Promise<unknown>;
  following: Promise<void> | null;
  /** The model that is loaded or being loaded, and what it has read since, by the hashes of what stood up to there. */
  awake: { chosen: Chosen; read: Set<string> } | null;
  /** Its instructions, before anybody asks. `ahead`: they are for the model that was chosen, not for one that is being tried. */
  reading: { hash: string; model: string; ahead: boolean; stop: AbortController } | null;
  words: { for: string; at: number; words: FirstWords } | null;
  /** Questions that wait until it is awake. `hash`: of the words they begin with. */
  waiting: Set<{ hash: string; leave(): void }>;
  /** How many models are being tried out or wait for it. What was awake before goes to sleep then, so it needn't read anything any more. */
  trying: number;
  /** When it was asked something the last time. */
  asked: number;
  /** When it fell over by itself. */
  falls: number[];
  /** It fell over again and again, so only the owner wakes it now. */
  rests: boolean;
  /** Whatever was awake before Switchyard was started again has been looked after. */
  tidied: boolean;
}
const g = globalThis as unknown as { __switchyardLocalBrain?: Shared };
const fresh = (): Shared => ({ line: Promise.resolve(), following: null, awake: null, reading: null, words: null, waiting: new Set(), trying: 0, asked: 0, falls: [], rests: false, tidied: false });
const shared = (g.__switchyardLocalBrain ??= fresh());

/** Tokens. With fewer, a speed isn't worth writing down. */
const LEAST_READ = 300;
const ANSWER_ENDS_WITHIN_MS = 120_000;
const WORDS_KEEP_MS = 5 * 60_000;
/** An assistant at work asks again and again. New instructions are read when it has been quiet for this long. */
const QUIET_MS = 45_000;
const KEEPS = 2_000;
const SHORT_TIME_MS = 10 * 60_000;
const LONGEST_MS = 30 * 60_000;
/** In a token, on average, for estimates. */
const LETTERS = 3.9;
/** Longer isn't an answer to "What is running?", but a model that got stuck. */
const TRY_MOST = 400;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function inLine<T>(work: () => Promise<T>): Promise<T> {
  const mine = shared.line.then(work);
  shared.line = mine.catch(() => {});
  return mine;
}

const engineOf = ({ engine }: Chosen) => ENGINES[engine ?? "own"];

async function wake(chosen: Chosen, how: { signal?: AbortSignal; note?(text: string): void }): Promise<void> {
  const engine = engineOf(chosen);
  const model = modelOf(chosen.from ?? chosen.model);
  const needs = model ? needsOf(model) : 0;
  if (engine.kind === "own") {
    const { free } = await lookAtMachine();
    const room = free === null ? null : free + await engineUse();
    if (room !== null && room < needs) throw new NoMemory(`it needs ${gigabytes(needs)}, and ${gigabytes(room)} are free`);
  }
  // Before it is loaded: whoever stops that in the middle has to give the memory back, too.
  shared.awake = { chosen, read: new Set() };
  await engine.wake(chosen.model, needs, how);
}

const ask = async (chosen: Chosen, body: Record<string, unknown>, signal?: AbortSignal) => {
  const engine = engineOf(chosen);
  return say({ url: await engine.chat(chosen.model) }, { model: chosen.model, ...body }, signal);
};

/** How long it takes to read this, as far as is known. */
export const readingMs = (letters: number, reads: number | undefined): number | null => (reads ? Math.round(letters / LETTERS / reads * 1_000) : null);

/** Lets it read what stands at the start of every conversation. `onUntil`: when it will be through. Returns how quickly it read, if that could be measured. */
async function read(chosen: Chosen, { system, tools, hash }: FirstWords, onUntil: (until: number | null) => void, signal?: AbortSignal): Promise<number | null> {
  const stop = new AbortController();
  const takes = readingMs(system.length + JSON.stringify(tools).length, chosen.reads);
  onUntil(takes && Date.now() + takes);
  shared.reading = { hash, model: chosen.model, ahead: !signal, stop };
  try {
    const { read: tokens, readMs } = await ask(chosen, { messages: [{ role: "system", content: system }, { role: "user", content: "Hello" }], tools, max_tokens: 1 }, AbortSignal.any([stop.signal, AbortSignal.timeout(LONGEST_MS), ...(signal ? [signal] : [])]));
    shared.awake?.read.add(hash);
    return tokens >= LEAST_READ ? tokens * 1_000 / readMs : null;
  } catch (error) {
    // There is something better to do now. It reads this again when it has time.
    if (stop.signal.aborted) return null;
    throw error;
  } finally {
    shared.reading = null;
  }
}

/** Returns how quickly it reads and writes, roughly. */
async function tryTool(chosen: Chosen, signal?: AbortSignal): Promise<Pick<Chosen, "reads" | "writes">> {
  const tool = await usesTool(await switchyardTools(), TRY_MOST, (body) => ask(chosen, body, signal));
  if (!tool) throw new Refusal(`${chosen.name} was tried with one of Switchyard's tools and couldn't use it. Choose another model.`);
  // The call of a tool comes in one piece when all of it is written. Only plain words show how long the writing takes.
  const words = await ask(chosen, { messages: [{ role: "user", content: "Count from one to thirty." }], max_tokens: 32 }, signal);
  const writes = Math.max(1, words.wrote - 1) * 1_000 / Math.max(1, words.ms - words.readMs);
  const readMs = Math.max(tool.ms / 10, tool.ms - tool.wrote * 1_000 / writes);
  // Of what it still knew, it reads next to nothing.
  return { writes, ...(tool.read > 50 ? { reads: tool.read * 1_000 / readMs } : {}) };
}

export interface Steps { signal: AbortSignal; /** `share`: how much of it is done, from 0 to 1. */ step(share: number, note: string): void }

/**
 * Loads a model, tries it, and lets it read its instructions: after that the
 * first answer is quick. What was awake before sleeps then. `take` is called
 * with what was found out, before anything else happens to the engine.
 */
export function tryOut(chosen: Chosen, { signal, step }: Steps, take: (tried: Chosen) => void): Promise<void> {
  shared.reading?.stop.abort();
  shared.trying += 1;
  return inLine(async () => {
    try {
      if (isAnswering()) {
        step(0, "Waits until the answer is finished");
        await answersEnd(signal);
      }
      if (chosenBrain()?.local) howItIs({ stage: "waking", text: `${chosen.name} is being tried out. It takes over as soon as it is ready.` });
      step(0.05, "Waking it up");
      await wake(chosen, { signal, note: (note) => step(0.05, note) });
      step(0.15, "Trying it out with one of Switchyard's tools");
      const tried = { ...chosen, ...await tryTool(chosen, signal) };
      const words = await firstWords(asBrain("local", tried));
      const began = Date.now();
      let until: number | null = null;
      const tell = () => step(until === null ? 0.25 : 0.25 + 0.75 * Math.min(0.98, (Date.now() - began) / (until - began)), `It reads its instructions${until === null ? "" : `: ${timeLeft(until - Date.now())}`}`);
      const clock = setInterval(tell, 2_000);
      try {
        const reads = await read(tried, words, (at) => { until = at; tell(); }, signal);
        shared.words = { for: tried.model, at: Date.now(), words };
        Object.assign(shared, { falls: [], rests: false });
        take({ ...tried, ...(reads ? { reads } : {}) });
      } finally {
        clearInterval(clock);
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof NoMemory || await noMemoryLeft()) {
        throw new Refusal(`There isn't enough memory for ${chosen.name}${error instanceof NoMemory && error.message ? `: ${error.message}` : " while your apps are running"}. Stop an app you don't need, or choose a smaller model.`);
      }
      throw error;
    } finally {
      shared.trying -= 1;
    }
    // Either it is all well, or whatever answered before has to be woken up again.
  }).finally(() => void follow());
}

/** Who waits for it to be awake doesn't have an answer yet that could be finished. */
const isAnswering = () => questionsOnTheirWay(true) > shared.waiting.size;
async function answersEnd(signal?: AbortSignal): Promise<void> {
  for (const until = Date.now() + ANSWER_ENDS_WITHIN_MS; isAnswering() && Date.now() < until; await pause(300)) signal?.throwIfAborted();
}

async function wordsFor(chosen: Chosen): Promise<FirstWords> {
  const { words } = shared;
  if (words && words.for === chosen.model && Date.now() - words.at < WORDS_KEEP_MS) return words.words;
  const now = await firstWords(asBrain("local", chosen));
  shared.words = { for: chosen.model, at: Date.now(), words: now };
  return now;
}
/** Something that stands in them has changed. */
export function forgetWords(): void { shared.words = null; }

const noMemoryLeft = async (): Promise<boolean> => shared.awake?.chosen.engine === "own" && endedForMemory();

/** It is gone although nobody sent it away. */
function fell(chosen: Chosen, forMemory: boolean): void {
  shared.awake = null;
  shared.falls = [...shared.falls.filter((at) => Date.now() - at < SHORT_TIME_MS), Date.now()];
  shared.rests = shared.falls.length >= (forMemory ? 2 : 3);
  if (forMemory) {
    howItIs({ stage: "memory", failed: true, text: shared.rests
      ? `${chosen.name} ran out of memory twice in a short time, so it rests now. Stop an app you don't need or choose a smaller model, then wake it up.`
      : `${chosen.name} ran out of memory. It wakes up again when there is room.` });
  } else if (shared.rests) howItIs({ stage: "gone", text: `${chosen.name} stopped again and again, so it rests now. Wake it up, or choose another model.` });
  else howItIs({ stage: "waking", doing: "stopped and is waking up again" });
}

const isChosen = (model: string): boolean => { const brain = chosenBrain(); return !!brain?.local && brain.model === model; };

/** Makes what is loaded follow what the owner chose, and wakes it when it should be awake and isn't. Safe to call at any time. */
export function follow(): Promise<void> {
  const { reading, waiting } = shared;
  if (reading?.ahead && !isChosen(reading.model)) reading.stop.abort();
  if (!chosenBrain()?.local) for (const { leave } of waiting) leave();
  return (shared.following ??= inLine(step).catch((error: unknown) => console.error("[brain]", error instanceof Error ? error.message : error)).finally(() => { shared.following = null; }));
}

async function step(): Promise<void> {
  const chosen = getSettings("brain").choices.local;
  if (!chosen || !chosenBrain()?.local) return rest();
  if (shared.rests || shared.trying) return;
  const engine = engineOf(chosen);
  const before = life();
  try {
    const awake = await engine.awake(chosen.model);
    if (awake && questionsOnTheirWay(true) && before.stage === "ready") return;
    if (awake === null && engine.kind !== "own") {
      shared.awake = null;
      return howItIs({ stage: "gone", text: `${engine.name} isn't running on this computer. Start it, and ${chosen.name} is back.` });
    }
    if (!awake) {
      if (shared.awake?.chosen.model === chosen.model) {
        // Somebody works with another model there. Ours comes back with the next question.
        if (await engine.taken?.(chosen.model)) return;
        const forMemory = await noMemoryLeft();
        fell(chosen, forMemory);
        if (forMemory || shared.rests) return;
      } else if (!before.failed) howItIs({ stage: "waking", doing: "is waking up" });
      await wake(chosen, {});
    } else if (shared.awake?.chosen.model !== chosen.model) shared.awake = { chosen, read: new Set() };
    if (shared.trying) return;
    // Loading it can take a while, too.
    if (!isChosen(chosen.model)) return step();
    const words = await wordsFor(chosen);
    const known = shared.awake?.read ?? new Set();
    const busy = known.size > 0 && Date.now() - shared.asked < QUIET_MS;
    // Who waits with other words than these wouldn't get anything from it.
    if (!known.has(words.hash) && !busy && [...shared.waiting].every(({ hash }) => hash === words.hash)) {
      await read(chosen, words, (until) => howItIs({ stage: "waking", doing: "reads its instructions", ...(until ? { until } : {}) }));
      if (!isChosen(chosen.model)) return step();
    }
    if (life().stage !== "ready") howItIs({ stage: "ready" });
  } catch (error) {
    if (await noMemoryLeft()) return fell(chosen, true);
    shared.awake = null;
    if (error instanceof NoMemory) {
      return howItIs({ stage: "memory", failed: true, text: `There isn't enough memory for ${chosen.name} right now${error.message ? `: ${error.message}` : ""}. Stop an app you don't need, or choose a smaller model. It wakes up as soon as there is room.` });
    }
    const text = error instanceof Refusal ? error.message : `${engine.name} has a problem with ${chosen.name}. Trying again.`;
    if (!(error instanceof Refusal) && before.text !== text) console.error("[brain]", error instanceof Error ? error.message : error);
    howItIs({ stage: "gone", failed: true, text });
  }
}

/** Gives the memory back while somebody else answers. */
async function rest(): Promise<void> {
  const chosen = shared.awake?.chosen ?? (shared.tidied ? null : getSettings("brain").choices.local);
  shared.tidied = true;
  if (!chosen) return;
  await answersEnd();
  shared.awake = null;
  await engineOf(chosen).rest(chosen.model).catch(() => {});
}

/** The owner says that it should try again. */
export function wakeAgain(): Promise<void> {
  Object.assign(shared, { falls: [], rests: false });
  howItIs({ stage: "waking", doing: "is waking up" });
  return follow();
}

/** Waits until the model on this computer can take a question that begins with these words, or until the owner has chosen somebody outside. */
export async function localReady(hash: string, signal: AbortSignal): Promise<void> {
  shared.asked = Date.now();
  const { reading, awake } = shared;
  // Its instructions are only a part of what it has to read now, so there is no use in finishing them first.
  if (reading && reading.hash !== hash) reading.stop.abort();
  if (!awake || life().stage !== "ready" || shared.following) {
    const mine = { hash, leave() {} };
    const left = new Promise<void>((leave, reject) => { mine.leave = leave; signal.addEventListener("abort", () => reject(signal.reason), { once: true }); });
    const through = async () => { do await follow(); while (shared.trying); };
    shared.waiting.add(mine);
    await Promise.race([through(), left]).finally(() => shared.waiting.delete(mine));
  }
  if (!chosenBrain()?.local) return;
  const { stage, text } = life();
  if (stage !== "ready") throw new Refusal(text ?? "The model on this computer is still waking up. Ask again in a moment.", 409);
}

/** One more message of a conversation. `hash`: of everything up to its end. */
export interface Part { hash: string; letters: number }

/** How many letters of a question it hasn't read yet. */
export function newLetters(parts: Part[]): number {
  const known = parts.findLastIndex(({ hash }) => shared.awake?.read.has(hash));
  return parts.slice(known + 1).reduce((sum, { letters }) => sum + letters, 0);
}

/** It has read this with a question, so it doesn't have to read it again. */
export function hasRead(parts: Pick<Part, "hash">[]): void {
  shared.asked = Date.now();
  const { awake } = shared;
  if (!awake) return;
  for (const { hash } of parts) awake.read.add(hash);
  for (const hash of awake.read) { if (awake.read.size <= KEEPS) break; awake.read.delete(hash); }
}
/** How quickly it reads here, if that is known. */
export const readsHere = (): number | undefined => getSettings("brain").choices.local?.reads;
/** The words it reads before anybody asks, to see whether they are the ones the assistant really comes with. */
export const wordsReadAhead = (): FirstWords | null => shared.words?.words ?? null;

/** A question to it ended badly. Why, for the owner, and whether it goes on by itself when it is asked again in a moment. */
export async function whyItFailed(said: string): Promise<{ text: string; again: boolean }> {
  const chosen = shared.awake?.chosen ?? getSettings("brain").choices.local;
  if (!chosen) return { text: "There is no model on this computer anymore.", again: false };
  const forMemory = /resource limitations|unexpectedly stopped|system memory/i.test(said) || await noMemoryLeft();
  if (!forMemory && await engineOf(chosen).awake(chosen.model).catch(() => null)) return { text: `${chosen.name} couldn't answer this. Say it in other words, or start a new conversation.`, again: false };
  // Two questions at once can fall over the same stone.
  if (shared.awake) fell(chosen, forMemory);
  void follow();
  return { text: life().text ?? `${chosen.name} stopped in the middle of it. It is waking up again.`, again: !shared.rests };
}

/** For tests. */
export function forgetLocal(): void { Object.assign(shared, fresh()); }
