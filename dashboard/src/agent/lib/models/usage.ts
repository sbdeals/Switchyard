/** What thinking has used and cost, counted from the brains' own numbers. */
import "server-only";
import { all, run } from "../core/db";
import { whereItIs, type Brain } from "./brain";
import { nameOf } from "./catalog";
import { costOf, dearest, googleStores, isCompany, knownModel, type Used } from "./clouds";
import type { BrainId, BrainInfo } from "./types";

/** What is known while an answer arrives. */
export interface Counter {
  fresh: number; cached: number; kept: number; keptLong: number; output: number;
  /** Nobody has told any numbers yet: then its length has to do. */
  told: boolean;
  letters: number;
  /** Dollars, from somebody who says it exactly. */
  cost: number | null;
}
export const counter = (): Counter => ({ fresh: 0, cached: 0, kept: 0, keptLong: 0, output: 0, told: false, letters: 0, cost: null });

interface Details { cached_tokens?: number; cache_write_tokens?: number; cache_write_tokens_details?: { ttl_12h_tokens?: number } }
interface Numbers {
  prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; prompt_tokens_details?: Details;
  input_tokens?: number; output_tokens?: number; input_tokens_details?: Details;
  cache_read_input_tokens?: number; cache_creation_input_tokens?: number; cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
  cost?: number;
}
interface Delta { content?: unknown; reasoning?: unknown; reasoning_content?: unknown; text?: unknown; thinking?: unknown; partial_json?: unknown; tool_calls?: { function?: { arguments?: unknown } }[] }

/** Here, what was read before and what is stored are parts of the sum. */
function partsOf(sum: number, details?: Details | null) {
  const cached = details?.cached_tokens ?? 0;
  const stored = details?.cache_write_tokens ?? 0;
  const keptLong = details?.cache_write_tokens_details?.ttl_12h_tokens ?? 0;
  return { fresh: sum - cached - stored, cached, kept: stored - keptLong, keptLong, told: true };
}

const lengthOf = (...texts: unknown[]): number => texts.reduce<number>((sum, text) => sum + (typeof text === "string" ? text.length : 0), 0);

/** Takes the numbers out of one piece of an answer, in any of the three ways brains speak. */
export function countWords(count: Counter, piece: unknown): void {
  const { usage, message, response, delta, choices } = (piece ?? {}) as { usage?: Numbers; message?: { usage?: Numbers }; response?: { usage?: Numbers }; delta?: Delta | string; choices?: { delta?: Delta }[] };
  for (const one of [delta, ...(choices ?? []).map((choice) => choice.delta)]) {
    if (typeof one === "string") count.letters += one.length;
    else if (one) count.letters += lengthOf(one.content, one.reasoning ?? one.reasoning_content, one.text, one.thinking, one.partial_json, ...(one.tool_calls ?? []).map((call) => call.function?.arguments));
  }
  for (const numbers of [usage, message?.usage, response?.usage]) {
    if (!numbers) continue;
    if (numbers.prompt_tokens !== undefined) {
      // Some leave thinking out of the answer, but not out of the sum.
      const output = Math.max(numbers.completion_tokens ?? 0, (numbers.total_tokens ?? 0) - numbers.prompt_tokens);
      Object.assign(count, partsOf(numbers.prompt_tokens, numbers.prompt_tokens_details), { output });
    } else if (numbers.input_tokens !== undefined && (response || numbers.input_tokens_details)) {
      Object.assign(count, partsOf(numbers.input_tokens, numbers.input_tokens_details), { output: numbers.output_tokens ?? 0 });
    } else {
      // The end repeats the sum, but not for how long.
      const long = numbers.cache_creation?.ephemeral_1h_input_tokens ?? count.keptLong;
      if (numbers.input_tokens !== undefined) count.fresh = numbers.input_tokens;
      if (numbers.cache_read_input_tokens !== undefined) count.cached = numbers.cache_read_input_tokens;
      if (numbers.cache_creation_input_tokens !== undefined) Object.assign(count, { kept: numbers.cache_creation_input_tokens - long, keptLong: long });
      // The beginning only tells the first word of the answer. The end tells all of them.
      if (numbers.output_tokens !== undefined) Object.assign(count, { output: numbers.output_tokens, told: !message });
    }
    if (typeof numbers.cost === "number") count.cost = numbers.cost;
  }
}

/** About four letters are a token. */
const tokens = (letters: number): number => Math.ceil(letters / 4);

/** `asked`: how long the question was, in letters. For an answer that was cut off before its numbers came. */
export function usedIn({ told, letters, fresh, cached, kept, keptLong, output }: Counter, asked: number): Used {
  const read = fresh + cached + kept + keptLong > 0;
  return { fresh: read ? fresh : told ? 0 : tokens(asked), cached, kept, keptLong, output: told ? output : Math.max(output, tokens(letters)) };
}

type Asked = Pick<Brain, "id" | "model" | "local" | "price">;

/** In millionths of a dollar. Null: nobody told us the price. */
function costFor({ id, model, local, price }: Asked, used: Used, exact: number | null): number | null {
  if (local || id === "chatgpt") return 0;
  if (exact !== null) return Math.round(exact * 1_000_000);
  const stored = id === "google" && !used.kept && googleStores(model) ? { ...used, fresh: 0, kept: used.fresh } : used;
  return price && costOf(price, stored, id === "openai" ? 2.5 : 2);
}

export function recordUsage(brain: Asked, count: Counter, asked: number, ms: number, ok: boolean): void {
  const used = usedIn(count, asked);
  run(
    "INSERT INTO model_usage (at, brain, model, local, input_tokens, output_tokens, cost_micros, ms, ok) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    Date.now(), brain.id, brain.model, brain.local ? 1 : 0, used.fresh + used.cached + used.kept + used.keptLong, used.output, costFor(brain, used, count.cost), ms, ok ? 1 : 0,
  );
}

interface Row { brain: BrainId; model: string; questions: number; cost: number; unpriced: number; input: number; output: number }

function rows(): Row[] {
  const now = new Date();
  return all<Row>(
    `SELECT brain, model, SUM(ok = 1 OR output_tokens > 0) AS questions, COALESCE(SUM(cost_micros), 0) AS cost, SUM(cost_micros IS NULL) AS unpriced,
            COALESCE(SUM(CASE WHEN cost_micros IS NULL THEN input_tokens END), 0) AS input, COALESCE(SUM(CASE WHEN cost_micros IS NULL THEN output_tokens END), 0) AS output
     FROM model_usage WHERE at >= ? GROUP BY brain, model ORDER BY questions DESC`, new Date(now.getFullYear(), now.getMonth(), 1).getTime(),
  );
}

/** In millionths of a dollar. What nobody told us the price of counts like the dearest model of that company, so that a limit holds. */
export function spentThisMonth(): number {
  return rows().reduce((sum, { brain, cost, input, output }) => {
    const most = dearest(brain);
    return sum + cost + (most ? costOf(most, { fresh: input, cached: 0, kept: 0, keptLong: 0, output }) : 0);
  }, 0);
}

export function monthSoFar(): BrainInfo["month"] {
  const asked = rows().filter(({ questions }) => questions > 0);
  const name = (brain: BrainId, model: string) => {
    const company = brain === "chatgpt" ? "openai" : brain;
    return (isCompany(company) ? knownModel(company, model)?.name : null) ?? nameOf(model);
  };
  return {
    cost: asked.reduce((sum, { cost }) => sum + cost, 0) / 1_000_000,
    unpriced: asked.reduce((sum, { unpriced }) => sum + unpriced, 0),
    by: asked.map(({ brain, model, questions, cost, unpriced }) => ({
      brain, name: `${name(brain, model)} ${whereItIs(brain)}`, questions, cost: unpriced ? null : cost / 1_000_000,
    })),
  };
}
