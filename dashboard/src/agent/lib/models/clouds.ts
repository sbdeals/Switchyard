/** Companies that answer for money, with the owner's own key: their models, what they cost, and why they say no. */
import "server-only";
import { Refusal } from "../core/route";
import { LEAST_CONTEXT } from "./catalog";
import type { ActiveBrain, BrainId, Price } from "./types";
import { ask, type Answer } from "./web";

export type Company = "openai" | "anthropic" | "openrouter" | "google";

export const COMPANIES: Record<Company, { name: string; base: string; speaks: ActiveBrain["speaks"]; line: string; keyPage: string }> = {
  // With tools and thinking, OpenAI's models only answer in their newer way.
  openai: { name: "OpenAI", base: "https://api.openai.com/v1", speaks: "responses", line: "The makers of ChatGPT. You pay by use. A ChatGPT plan doesn’t cover it.", keyPage: "https://platform.openai.com/api-keys" },
  anthropic: { name: "Anthropic", base: "https://api.anthropic.com", speaks: "anthropic", line: "The makers of Claude. You pay by use. A Claude plan doesn’t cover it.", keyPage: "https://platform.claude.com/settings/keys" },
  google: { name: "Google", base: "https://generativelanguage.googleapis.com/v1beta/openai", speaks: "chat", line: "The makers of Gemini. Some models are free up to a limit; Google may then use your questions to improve its products.", keyPage: "https://aistudio.google.com/apikey" },
  openrouter: { name: "OpenRouter", base: "https://openrouter.ai/api/v1", speaks: "chat", line: "One key for the models of many companies. OpenRouter passes your questions on to them.", keyPage: "https://openrouter.ai/settings/keys" },
};

export const isCompany = (id: unknown): id is Company => typeof id === "string" && Object.hasOwn(COMPANIES, id);

export interface CloudModel {
  id: string;
  name: string;
  line: string;
  contextLength: number;
  maxOutput: number | null;
  vision: boolean;
  /** Null: it isn't known. */
  price: Price | null;
  recommended?: boolean;
  /** A custom server may offer Responses alongside Chat Completions. */
  supportsResponses?: boolean;
}

const price = (input: number, output: number, cached: number): Price => ({ input, output, cached });
type Known = Pick<CloudModel, "id" | "name" | "line" | "price"> & Partial<CloudModel>;

/** From the companies' price lists, December 2026. In the order in which they are offered; older ones have no line. */
const KNOWN: Record<Exclude<Company, "openrouter">, { most: Pick<CloudModel, "contextLength" | "maxOutput" | "vision">; models: Known[] }> = {
  openai: {
    most: { contextLength: 1_050_000, maxOutput: 128_000, vision: true },
    models: [
      { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", line: "Clever and quick. Good for nearly everything.", price: price(2, 10, 0.1), recommended: true },
      { id: "gpt-6.3-astra", name: "GPT-6.3 Astra", line: "The cleverest one, for the hardest jobs.", price: price(8, 40, 0.4) },
      { id: "gpt-6.1-terra", name: "GPT-6.1 Terra", line: "Half the price, for everyday jobs.", price: price(1, 5, 0.05) },
      { id: "gpt-6-luna", name: "GPT-6 Luna", line: "Very cheap, for simple jobs.", price: price(0.1, 0.5, 0.01) },
      { id: "gpt-6.2-astra", name: "GPT-6.2 Astra", line: "", price: price(8, 40, 0.4) },
      { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", line: "", price: price(2, 10, 0.1) },
      { id: "gpt-6-sol", name: "GPT-6 Sol", line: "", price: price(2, 10, 0.2) },
      { id: "gpt-6-astra", name: "GPT-6 Astra", line: "", price: price(10, 50, 1) },
    ],
  },
  anthropic: {
    most: { contextLength: 1_000_000, maxOutput: 128_000, vision: true },
    models: [
      { id: "claude-opus-5-6", name: "Claude Opus 5.6", line: "Clever and careful. Good for nearly everything, also for long jobs.", price: price(4, 20, 0.2), recommended: true },
      { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", line: "Half the price, for everyday jobs.", price: price(2, 10, 0.1) },
      { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", line: "Quick and very cheap, for simple jobs.", price: { ...price(0.1, 0.5, 0.01), long: { from: 100_000, ...price(0.5, 2.5, 0.05) } } },
      { id: "claude-fable-5-2", name: "Claude Fable 5.2", line: "The cleverest one, for the hardest jobs.", price: price(8, 40, 0.2) },
      { id: "claude-fable-5-1", name: "Claude Fable 5.1", line: "", price: price(10, 50, 0.25) },
      { id: "claude-fable-5", name: "Claude Fable 5", line: "", price: price(10, 50, 1) },
      { id: "claude-opus-5-5", name: "Claude Opus 5.5", line: "", price: price(4, 20, 0.2) },
      ...["claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-opus-4-5"].map((id) => ({ id, name: id, line: "", price: price(5, 25, 0.5) })),
      { id: "claude-opus-4-1", name: "Claude Opus 4.1", line: "", price: price(15, 75, 1.5) },
      { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", line: "", price: price(2, 10, 0.1) },
      { id: "claude-sonnet-5", name: "Claude Sonnet 5", line: "", price: price(2, 10, 0.2) },
      ...["claude-sonnet-4-6", "claude-sonnet-4-5"].map((id) => ({ id, name: id, line: "", price: price(3, 15, 0.3) })),
      { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", line: "", price: price(1, 5, 0.1), contextLength: 200_000, maxOutput: 64_000 },
    ],
  },
  google: {
    most: { contextLength: 1_048_576, maxOutput: 65_536, vision: true },
    models: [
      { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", line: "Clever and quick. Good for nearly everything. Free up to a limit.", price: price(1.5, 7.5, 0.075), recommended: true },
      { id: "gemini-4-carbon", name: "Gemini 4 Carbon", line: "The cleverest one, for the hardest jobs.", price: price(4, 20, 0.2) },
      { id: "gemini-4-neon", name: "Gemini 4 Neon", line: "Between the two.", price: price(3, 15, 0.15) },
      { id: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash Lite", line: "Cheap, for simple jobs. Free up to a limit.", price: price(0.3, 2.5, 0.03) },
      { id: "gemini-helium", name: "Gemini Helium", line: "", price: price(1.5, 7.5, 0.075) },
      { id: "gemini-4-argon", name: "Gemini 4 Argon", line: "", price: price(4, 20, 0.2) },
      // The introductory price ends with the year 2026.
      ...["gemini-3.8-flash", "gemini-3.6-flash"].map((id) => ({ id, name: id, line: "", price: price(1.5, 7.5, 0.15) })),
      { id: "gemini-3.7-flash", name: "Gemini 3.7 Flash", line: "", price: price(0.75, 3.75, 0.075) },
      { id: "gemini-3.1-flash-lite", name: "Gemini 3.1 Flash Lite", line: "", price: price(0.25, 1.5, 0.025) },
    ],
  },
};
/** OpenRouter has hundreds. These come first. */
const FIRST: Record<string, string> = {
  "anthropic/claude-opus-5.6": "Clever and careful. Good for nearly everything, also for long jobs.",
  "openai/gpt-6.2-sol": "Clever and quick, for half the price.",
  "google/gemini-4-hydrogen": "Clever and quick, for a little less.",
  "moonshotai/kimi-k3.2-flash": "Cheap, for everyday jobs.",
  "openai/gpt-6-luna": "Very cheap, for simple jobs.",
};
/** Not for conversations. */
const OTHER_KINDS = /image|audio|realtime|live|tts|transcribe|search|embedding|codex|cyber|robotics|computer|moderation/;
const DATED = /-\d{4}-?\d{2}-?\d{2}$/;
const UNKNOWN = "Its price isn't known here.";

/** What a question used, in tokens. */
export interface Used {
  /** Read for the first time. */
  fresh: number;
  /** Read before, so it is cheaper. */
  cached: number;
  /** Read and stored for the next question, for minutes or for hours. That costs a little more. */
  kept: number;
  keptLong: number;
  output: number;
}

/** In millionths of a dollar. `hours`: how many times the price is taken for storing something for hours. */
export function costOf(price: Price, { fresh, cached, kept, keptLong, output }: Used, hours = 2): number {
  const { long } = price;
  const now = long && fresh + cached + kept + keptLong > long.from ? long : price;
  return Math.round(now.input * (fresh + 1.25 * kept + hours * keptLong) + now.cached * cached + now.output * output);
}

/** From this day on, Google takes a quarter more for what it stores of a question to these models. It doesn't tell how much that was, so everything new counts. */
export const googleStores = (model: string): boolean => Date.now() >= Date.UTC(2027, 0, 12) && /^gemini-(4|helium)/.test(model);

/** In dollars. The assistant asks about three times for one question of the owner's. Most of it was read before, and the rest is stored for the next time. */
export const perQuestion = (price: Price | null): number | null =>
  price && costOf(price, { fresh: 0, cached: 24_000, kept: 12_000, keptLong: 0, output: 800 }) / 1_000_000;

/** For a limit that must hold although nobody told us a price. Null: there is no price list to look at. */
export function dearest(id: BrainId): Price | null {
  if (id === "openrouter") return dearest("anthropic");
  if (!isCompany(id)) return null;
  return KNOWN[id].models.map(({ price }) => price!).reduce((most, one) => (one.output > most.output ? one : most));
}

export function headersOf(id: Company, key: string): Record<string, string> {
  return id === "anthropic" ? { "x-api-key": key, "anthropic-version": "2023-06-01" } : { authorization: `Bearer ${key}` };
}

function known(id: Exclude<Company, "openrouter">, model: string): (CloudModel & { place: number }) | null {
  const { most, models } = KNOWN[id];
  const place = models.findIndex((one) => one.id === model.replace(DATED, ""));
  return place < 0 ? null : { ...most, ...models[place], place };
}

/** The facts of one model, also when its company can't be asked right now. */
export const knownModel = (id: Company, model: string): CloudModel | null => (id === "openrouter" ? null : known(id, model));

/** What a company offers, before there is a key to ask with. */
export const knownModels = (id: Company): CloudModel[] => (id === "openrouter" ? [] : KNOWN[id].models.filter(({ line }) => line).map((one) => ({ ...KNOWN[id].most, ...one })));

/** Whose key this is, as far as that can be seen. */
export const whoseKey = (key: string): Company | null =>
  /^sk-ant-/.test(key) ? "anthropic" : /^sk-or-/.test(key) ? "openrouter" : /^(AIza|AQ\.)/.test(key) ? "google" : /^sk-/.test(key) ? "openai" : null;

interface Listed { data?: { id: string; display_name?: string; max_input_tokens?: number; max_tokens?: number; capabilities?: { image_input?: { supported?: boolean } } }[] }
interface GoogleListed { models?: { name: string; displayName?: string; inputTokenLimit?: number; outputTokenLimit?: number; supportedGenerationMethods?: string[] }[] }
interface RouterListed {
  data?: {
    id: string; name: string; context_length: number; supported_parameters?: string[]; architecture?: { input_modalities?: string[] };
    pricing: { prompt: string; completion: string; input_cache_read?: string }; top_provider?: { max_completion_tokens?: number | null };
  }[];
}

async function read<T>(id: Company, url: string, headers: Record<string, string>): Promise<T> {
  const { name } = COMPANIES[id];
  let answer: Answer<T>;
  try { answer = await ask<T>(url, { headers, timeoutMs: 20_000 }); } catch { throw new Refusal(`${name} can't be reached right now. Is this computer connected to the internet?`, 503); }
  if (answer.status !== 200 || !answer.json) throw new Refusal(whyNot(answer.status, answer.text, name).text);
  return answer.json;
}

/** The models this key may use, the best ones to choose first. Reading the list costs nothing and shows whether the key works. */
export async function companyModels(id: Company, key: string): Promise<CloudModel[]> {
  const { base } = COMPANIES[id];
  if (id === "openrouter") {
    // Everybody may read the list, so it says nothing about the key.
    await read(id, `${base}/key`, headersOf(id, key));
    return routerModels((await read<RouterListed>(id, `${base}/models`, headersOf(id, key))).data ?? []);
  }
  const listed: Omit<CloudModel, "price" | "line">[] = id === "google"
    ? ((await read<GoogleListed>(id, `${base.replace(/\/openai$/, "")}/models?pageSize=1000`, { "x-goog-api-key": key })).models ?? [])
        .filter(({ name, supportedGenerationMethods }) => name.startsWith("models/gemini-") && supportedGenerationMethods?.includes("generateContent"))
        .map((one) => ({ id: one.name.slice(7), name: one.displayName ?? one.name.slice(7), contextLength: one.inputTokenLimit ?? 0, maxOutput: one.outputTokenLimit ?? null, vision: true }))
    : ((await read<Listed>(id, id === "anthropic" ? `${base}/v1/models?limit=1000` : `${base}/models`, headersOf(id, key))).data ?? [])
        .filter(({ id: model }) => id === "anthropic" || /^gpt-\d/.test(model))
        .map((one) => ({ id: one.id, name: one.display_name ?? one.id, contextLength: one.max_input_tokens ?? 0, maxOutput: one.max_tokens ?? null, vision: one.capabilities?.image_input?.supported ?? false }));
  const models = listed.filter((one) => !OTHER_KINDS.test(one.id)).map((one): CloudModel & { place: number } => {
    const facts = known(id, one.id);
    return {
      ...one, line: UNKNOWN, price: null, place: Infinity, ...facts, id: one.id, name: facts && facts.name !== facts.id ? facts.name : one.name,
      contextLength: one.contextLength || facts?.contextLength || 128_000, maxOutput: one.maxOutput ?? facts?.maxOutput ?? null, vision: one.vision || (facts?.vision ?? false),
    };
  });
  return models
    // One that is there under its plain name isn't offered a second time with its date.
    .filter((one) => !DATED.test(one.id) || !models.some((other) => other.id === one.id.replace(DATED, "")))
    .sort((a, b) => (a.place === b.place ? a.id.localeCompare(b.id) : a.place - b.place))
    .map(({ place, ...model }) => (void place, model));
}

function routerModels(list: NonNullable<RouterListed["data"]>): CloudModel[] {
  const first = Object.keys(FIRST);
  const place = ({ id }: { id: string }) => (first.includes(id) ? first.indexOf(id) : first.length);
  const best = first.find((id) => list.some((one) => one.id === id));
  return list
    .filter(({ id, context_length, supported_parameters }) => supported_parameters?.includes("tools") && context_length >= LEAST_CONTEXT && !/:batch$|^~/.test(id))
    .map((one): CloudModel => {
      const [input, output, cached] = [one.pricing.prompt, one.pricing.completion, one.pricing.input_cache_read ?? one.pricing.prompt].map((text) => Number(text) * 1_000_000);
      const told = input >= 0 && output >= 0;
      return {
        id: one.id, name: one.name, line: FIRST[one.id] ?? (told ? "" : UNKNOWN), contextLength: one.context_length, maxOutput: one.top_provider?.max_completion_tokens ?? null,
        vision: one.architecture?.input_modalities?.includes("image") ?? false, price: told ? { input: round(input), output: round(output), cached: round(cached) } : null,
        ...(one.id === best ? { recommended: true } : {}),
      };
    })
    .sort((a, b) => place(a) - place(b) || a.id.localeCompare(b.id));
}
const round = (dollars: number): number => Number(dollars.toPrecision(6));

export interface Why { code: string; text: string; /** When it is over by itself, if that is known. */ until?: number }

/** "Your own server" in the middle of a sentence. */
export const within = (name: string): string => name.replace(/^Your /, "your ");

/** Why a brain said no, for the owner. `said`: its own words, which are for programs and technicians. */
export function whyNot(status: number, said: string, name: string): Why {
  const says = (pattern: RegExp) => pattern.test(said);
  if (status === 401 || (status === 400 && says(/valid API key|API_KEY_INVALID/i))) return { code: "auth", text: `${name} didn't accept this key.` };
  if (status === 402 || says(/credit balance is too low|insufficient_quota|insufficient credits/i) || (status === 429 && name === "OpenAI" && says(/exceeded your current quota/i))) {
    return { code: "billing", text: `There is no money left on your account at ${within(name)}. Add some there, and it goes on.` };
  }
  if (says(/country, region, or territory|location is not supported/i)) return { code: "region", text: `${name} doesn't answer from where this computer is.` };
  if (status === 429) {
    return { code: "rate_limit", text: name === "Google" ? "Your Google key has reached its limit for now. Wait a while, or turn on paid use in Google AI Studio." : `That was too much at once for ${within(name)}. Try again in a minute.` };
  }
  if (status === 403) return { code: "model_not_found", text: `Your key for ${within(name)} may not use this model. Choose another one, or allow it there.` };
  if (status === 404) return { code: "model_not_found", text: `${name} doesn't have this model (anymore). Choose another one.` };
  if (status === 413 || says(/context.{0,20}(length|window)|prompt is too long|maximum.{0,20}tokens|too many tokens/i)) return { code: "context_overflow", text: "This conversation has become too long. Start a new one." };
  if (status === 529 || status === 503) return { code: "overloaded", text: `${name} has too much to do right now. Try again in a minute.` };
  if (status >= 500) return { code: "failed", text: `${name} has a problem right now. Try again in a while.` };
  return { code: "failed", text: `${name} didn't understand the question.` };
}
