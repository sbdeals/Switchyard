/** What the page says about the ways to think. */
import type { Job } from "@/agent/lib/core/types";
import type { BrainId, BrainInfo, BrainState } from "@/agent/lib/models/types";

export type Way = "here" | "plan" | "key";
export const wayOf = (id: BrainId): Way => (id === "local" ? "here" : id === "chatgpt" ? "plan" : "key");

/** "about 3 cents" */
export function cents(dollars: number): string {
  if (dollars < 0.01) return "less than a cent";
  if (dollars >= 0.995) return `about $${dollars.toFixed(2)}`;
  const whole = Math.round(dollars * 100);
  return whole === 1 ? "about a cent" : `about ${whole} cents`;
}

export function money(dollars: number): string {
  if (dollars <= 0) return "nothing";
  return dollars < 0.01 ? "less than a cent" : `$${dollars.toFixed(2)}`;
}

/** What a month cost, as far as anybody knows: nobody may have told the price of some questions. */
export function spent({ cost, unpriced }: { cost: number; unpriced: number }): string {
  if (!unpriced) return money(cost);
  return cost < 0.01 ? "price unknown" : `${money(cost)} and more`;
}

/** What somebody typed as a limit: dollars, null for none, or undefined if it isn't clear. "1,000" could be one dollar or a thousand. */
export function limitFrom(typed: string): number | null | undefined {
  if (!typed.trim()) return null;
  const amount = typed.trim().replace(/^\$\s*/, "").replace(/\s*(\$|dollars?|usd)$/i, "");
  return /^\d+([.,]\d{1,2})?$/.test(amount) ? Number(amount.replace(",", ".")) : undefined;
}

/** Of four tokens, about three are words. */
export function wordsASecond(tokens: number | undefined): string | null {
  if (!tokens) return null;
  const words = tokens * 0.75;
  return words < 0.95 ? "less than one word a second" : words < 1.5 ? "about one word a second" : `about ${Math.round(words)} words a second`;
}

export const canAnswer = (stage: BrainState["stage"]): boolean => !["none", "getting", "memory", "gone", "refused"].includes(stage);

/** How the chosen one is, on its card. */
export const onDuty = (stage: BrainState["stage"]): string => (stage === "waking" ? "Waking up" : stage === "failing" ? "Didn’t answer just now" : canAnswer(stage) ? "Answers now" : "Chosen, but it can’t answer");

const big = (text: string) => text[0].toUpperCase() + text.slice(1);
const list = (names: string[]) => names.join(", ").replace(/, ([^,]*)$/, " and $1");
const several = (count: number, text: string) => `${count} model${count === 1 ? "" : "s"} ${text}`;

export interface Comparison {
  way: Way;
  title: string;
  line: string;
  pay: string;
  reads: string;
  good: string;
  speed: string;
  /** How far it is set up. */
  status: string;
  /** It waits for the owner, or it is broken. */
  tone: "plain" | "waits" | "wrong";
}

/** The three ways, with the same questions answered for each. `getting`: a model is being got for this computer. */
export function compare({ active, engine, signIn, ways }: BrainInfo, getting?: Job): Comparison[] {
  const local = ways.find(({ kind }) => kind === "local")!;
  const outside = ways.filter(({ kind }) => kind === "key" || kind === "custom");
  const now = outside.find(({ id }) => id === active?.id);
  const price = now?.models.find(({ id }) => id === now.model)?.perQuestion;
  const usual = outside.flatMap(({ models }) => models.filter(({ recommended }) => recommended).flatMap(({ perQuestion }) => perQuestion ?? []));
  const keys = outside.filter(({ keyHint, url }) => keyHint || url);

  const fitting = local.models.filter(({ fits }) => fits !== "no");
  const mine = local.models.find(({ id }) => id === local.model);
  const here = getting?.state === "running" ? `Getting ${getting.title}${getting.progress === null ? "" : `: ${Math.floor(getting.progress * 100)}%`}`
    : engine.needsProgram ? "Needs one free program first"
    : local.ready && mine?.installed ? `${mine.name} is here`
    : !local.models.length ? "No model is here yet"
    : !fitting.length ? "None fits right now"
    : several(fitting.length, fitting.some(({ fits }) => fits) ? `fit${fitting.length === 1 ? "s" : ""} on this computer` : "to choose from");
  const SIGNED = { out: "Not signed in", waiting: "Waiting for your code", in: signIn.plan ? `Signed in with ${signIn.plan}` : "Signed in", ended: "The sign-in has ended" } as const;

  return [{
    way: "here", title: "On this computer", line: local.line, pay: "Nothing", reads: engine.kind === "lmstudio" ? "Nobody but your own computers" : "Nobody else",
    good: "Managing apps, coding and multi-step tasks",
    speed: wordsASecond(mine?.writes) ?? "Depends on your model and hardware",
    status: here, tone: "plain",
  }, {
    way: "plan", title: "Your ChatGPT plan", line: ways.find(({ kind }) => kind === "plan")!.line, pay: "Nothing extra, unless you bought credits", reads: "OpenAI",
    good: "Managing apps, coding and multi-step tasks", speed: "Depends on the model and service",
    status: SIGNED[signIn.state], tone: signIn.state === "waiting" ? "waits" : signIn.state === "ended" ? "wrong" : "plain",
  }, {
    way: "key", title: "A key of your own", line: "An account with a company, paid by use. Or a server that you look after.",
    pay: now?.kind === "custom" ? "Only what your server costs you" : price ? `${big(cents(price))} a question` : usual.length ? `Mostly ${between(usual)} a question` : "By use",
    reads: now?.kind === "custom" ? "Your own server" : now?.name ?? "The company you choose",
    good: "Managing apps, coding and multi-step tasks", speed: now?.kind === "custom" ? "Depends on your server" : "Depends on the model and service",
    status: !keys.length ? "No key yet" : keys.length === 1 && keys[0].kind === "custom" ? "Your own server"
      : `Key${keys.length === 1 ? "" : "s"} for ${list(keys.map(({ kind, name }) => (kind === "custom" ? "your own server" : name)))}`,
    tone: keys.some(({ id, problem }) => problem && id === active?.id) ? "wrong" : "plain",
  }];
}

/** "3 to 7 cents" */
function between(prices: number[]): string {
  const [least, most] = [Math.min(...prices), Math.max(...prices)].map((dollars) => Math.max(1, Math.round(dollars * 100)));
  return least === most ? cents(prices[0]) : `${least} to ${most} cents`;
}
