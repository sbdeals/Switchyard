/** How the brain is right now, in one line that is the same everywhere. In memory. */
import "server-only";
import { runningJob } from "../core/jobs";
import { publish } from "../core/live";
import { getSettings } from "../core/settings";
import { chosenBrain } from "./brain";
import type { BrainState } from "./types";

/**
 * The model on this computer. `doing`: "is getting ready", with the time that is left. `text`: a whole sentence instead.
 * `failed`: it couldn't be woken, and the next attempts aren't worth a word.
 */
export interface Life { stage: "waking" | "ready" | "memory" | "gone"; doing?: string; text?: string; until?: number; failed?: boolean }

interface Question { name: string; local: boolean; shown: boolean; from: number; until: number | null; answering: boolean; stop(): void }

interface Shared {
  life: Life & { from: number };
  questions: Set<Question>;
  problem: { at: number; text: string; until: number | null } | null;
  told: string;
  clock: NodeJS.Timeout | null;
  /** When the problem is over by itself. */
  over: NodeJS.Timeout | null;
}
const fresh = (): Omit<Shared, "clock" | "over"> => ({ life: { stage: "ready", from: 0 }, questions: new Set(), problem: null, told: "" });
const g = globalThis as unknown as { __switchyardBrainState?: Shared };
const shared = (g.__switchyardBrainState ??= { ...fresh(), clock: null, over: null });

const TICK_MS = 2_000;
const JUST_NOW_MS = 90_000;

/** "about 2 minutes left" */
export function timeLeft(ms: number): string {
  if (ms <= 0) return "a moment longer";
  if (ms < 8_000) return "a few seconds left";
  if (ms < 90_000) return `about ${Math.ceil(ms / 10_000) * 10} seconds left`;
  return `about ${Math.round(ms / 60_000)} minutes left`;
}

/** On the owner's clock: "at 15:40", "tomorrow at 9:00", "on Friday at 9:00" */
export function clockTime(at: number, now = Date.now()): string {
  const timeZone = getSettings("assistant").timezone || undefined;
  const part = (options: Intl.DateTimeFormatOptions, when: number) => new Intl.DateTimeFormat("en-GB", { timeZone, ...options }).format(when);
  const time = `at ${part({ hour: "numeric", minute: "2-digit" }, at)}`;
  const day = (when: number) => part({ dateStyle: "short" }, when);
  if (day(at) === day(now)) return time;
  return day(at) === day(now + 24 * 60 * 60_000) ? `tomorrow ${time}` : `on ${part({ weekday: "long" }, at)} ${time}`;
}

function counting(stage: BrainState["stage"], doing: string, from: number, until: number | null | undefined): BrainState {
  if (!until) return { stage, text: `${doing}.`, progress: null };
  return { stage, text: `${doing}: ${timeLeft(until - Date.now())}`, progress: Math.min(0.98, Math.max(0, (Date.now() - from) / Math.max(1, until - from))) };
}

export function brainState(): BrainState {
  const brain = chosenBrain();
  const { life, problem } = shared;
  const plain = (stage: BrainState["stage"], text: string): BrainState => ({ stage, text, progress: null });
  if (!brain || (brain.local && life.stage === "gone")) {
    const job = runningJob("model");
    if (job) return { stage: "getting", text: `Getting ${job.title} ready${job.progress === null ? "." : `: ${Math.floor(job.progress * 100)}%`}`, progress: job.progress };
  }
  if (!brain) return plain("none", getSettings("brain").private ? "Private mode is on, and no model on this computer is ready." : "No brain is chosen yet.");
  if (brain.local && life.stage !== "ready") {
    return life.text ? plain(life.stage, life.text) : counting(life.stage, `${brain.name} ${life.doing}`, life.from, life.until);
  }
  // Outside, the one that was asked finishes its answer, also when the owner has chosen another one since.
  const questions = [...shared.questions].filter(({ local, shown }) => shown && local === brain.local);
  const answering = questions.find((one) => one.answering);
  if (answering) return plain("answering", `${brain.local ? brain.name : answering.name} is answering.`);
  const [reading] = questions;
  if (reading && brain.local) return counting("reading", `${brain.name} is reading`, reading.from, reading.until);
  if (problem?.until === 0 && Date.now() - problem.at < JUST_NOW_MS) return plain("failing", problem.text);
  if (reading) return plain("answering", `${reading.name} is thinking.`);
  if (problem?.until && problem.until > Date.now()) return plain("refused", problem.text);
  return plain("ready", `${brain.label} is ready.`);
}

/** Tells every page, if there is something new to tell. */
export function tellState(): void {
  const state = brainState();
  const counts = state.progress !== null && (state.stage === "waking" || state.stage === "reading");
  if (counts && !shared.clock) (shared.clock = setInterval(tellState, TICK_MS)).unref();
  else if (!counts && shared.clock) { clearInterval(shared.clock); shared.clock = null; }
  const line = `${state.stage} ${state.text}`;
  if (line === shared.told) return;
  shared.told = line;
  publish({ type: "brain", state });
}

export function howItIs(life: Life): void {
  shared.life = { ...life, from: Date.now() };
  tellState();
}
export const life = (): Life => shared.life;

export interface Asked { /** `until`: when it will have read it, as far as that can be known. */ reads(until: number | null): void; answers(): void; end(): void }

/** A question on its way to a brain. `stop`: ends it, for example when private mode is switched on. `shown`: it goes to the brain that the owner chose. */
export function question({ name, local }: { name: string; local: boolean }, stop: () => void, shown = true): Asked {
  const mine: Question = { name, local, shown, from: Date.now(), until: null, answering: false, stop };
  shared.questions.add(mine);
  tellState();
  return {
    reads(until) { Object.assign(mine, { from: Date.now(), until }); tellState(); },
    answers() { if (!mine.answering) { mine.answering = true; tellState(); } },
    end() { if (shared.questions.delete(mine)) tellState(); },
  };
}

export const questionsOnTheirWay = (local: boolean): number => [...shared.questions].filter((one) => one.local === local).length;

/** Nothing that is still on its way to somebody outside may go on. */
export function stopOutside(): void { for (const one of [...shared.questions]) if (!one.local) one.stop(); }

/**
 * `until`: how long it will be like this. Infinity: until something changes. 0: it may well work the next time.
 * null: it was only about this one question, and says nothing about the brain.
 */
export function noteProblem(text: string, until: number | null): void {
  if (until === null && (shared.problem?.until ?? 0) > Date.now()) return;
  shared.problem = { at: Date.now(), text, until };
  tellState();
  if (shared.over) clearTimeout(shared.over);
  const ms = until ? until - Date.now() : JUST_NOW_MS;
  // Longer than that a timer can't wait.
  shared.over = ms < 2 ** 31 ? setTimeout(tellState, ms) : null;
  shared.over?.unref();
}
export function clearProblem(): void {
  if (!shared.problem) return;
  shared.problem = null;
  tellState();
}

/** Why the last question failed, in the owner's words, if that was just now. */
export function recentBrainProblem(): string | null {
  const { problem } = shared;
  return problem && Date.now() - problem.at < JUST_NOW_MS ? problem.text : null;
}

/** For tests. */
export function forgetState(): void {
  if (shared.clock) clearInterval(shared.clock);
  if (shared.over) clearTimeout(shared.over);
  Object.assign(shared, fresh(), { clock: null, over: null });
}
