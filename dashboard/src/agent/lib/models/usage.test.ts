import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { run } from "../core/db";
import type { Brain } from "./brain";
import { DEFAULT_OPTIONS } from "./options";
import { counter, countWords, monthSoFar, recordUsage, spentThisMonth, usedIn } from "./usage";

const brain = (over: Partial<Brain>): Brain => ({
  id: "openai", model: "gpt-6.2-sol", name: "GPT-6.2 Sol", label: "GPT-6.2 Sol from OpenAI", local: false, speaks: "responses", contextLength: 200_000, vision: true, options: DEFAULT_OPTIONS, price: { input: 2, output: 10, cached: 0.1 }, ...over,
});
const read = (...pieces: unknown[]) => { const count = counter(); for (const piece of pieces) countWords(count, piece); return usedIn(count, 0); };

beforeEach(() => { run("DELETE FROM model_usage"); });

describe("counting", () => {
  it("understands how OpenAI's newer way counts", () => {
    expect(read(
      { type: "response.output_text.delta", delta: "Hello" },
      { type: "response.completed", response: { usage: { input_tokens: 5_000, input_tokens_details: { cached_tokens: 4_000 }, output_tokens: 70, output_tokens_details: { reasoning_tokens: 50 } } } },
    )).toEqual({ fresh: 1_000, cached: 4_000, kept: 0, keptLong: 0, output: 70 });
    // The example in OpenAI's own guide: what it stores for the next question, for half an hour and for half a day.
    const stored = { cached_tokens: 4_000, cache_write_tokens: 7_000, cache_write_tokens_details: { ttl_30m_tokens: 3_000, ttl_12h_tokens: 4_000 } };
    expect(read({ type: "response.completed", response: { usage: { input_tokens: 12_000, input_tokens_details: stored, output_tokens: 70 } } })).toEqual({ fresh: 1_000, cached: 4_000, kept: 3_000, keptLong: 4_000, output: 70 });
  });

  it("understands how Anthropic counts, piece by piece", () => {
    expect(read(
      { type: "message_start", message: { usage: { input_tokens: 12, cache_read_input_tokens: 4_000, cache_creation_input_tokens: 900, cache_creation: { ephemeral_5m_input_tokens: 600, ephemeral_1h_input_tokens: 300 }, output_tokens: 1 } } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "Hello" } },
      { type: "message_delta", usage: { output_tokens: 44 } },
    )).toEqual({ fresh: 12, cached: 4_000, kept: 600, keptLong: 300, output: 44 });
    expect(read({ usage: { input_tokens: 5, cache_creation_input_tokens: 100, output_tokens: 3 } })).toMatchObject({ fresh: 5, kept: 100, output: 3 });
    // The end repeats the sums, but not for how long something is stored.
    expect(read(
      { type: "message_start", message: { usage: { input_tokens: 12, cache_read_input_tokens: 0, cache_creation_input_tokens: 900, cache_creation: { ephemeral_5m_input_tokens: 600, ephemeral_1h_input_tokens: 300 }, output_tokens: 1 } } },
      { type: "message_delta", usage: { input_tokens: 12, cache_creation_input_tokens: 900, cache_read_input_tokens: 0, output_tokens: 44 } },
    )).toEqual({ fresh: 12, cached: 0, kept: 600, keptLong: 300, output: 44 });
  });

  it("understands the way most others count, and thinking that isn't counted as an answer", () => {
    expect(read({ choices: [], usage: { prompt_tokens: 300, completion_tokens: 20, total_tokens: 320, prompt_tokens_details: { cached_tokens: 100 } } })).toEqual({ fresh: 200, cached: 100, kept: 0, keptLong: 0, output: 20 });
    expect(read({ choices: [], usage: { prompt_tokens: 300, completion_tokens: 20, total_tokens: 320, prompt_tokens_details: { cached_tokens: 100, cache_write_tokens: 150 } } })).toMatchObject({ fresh: 50, cached: 100, kept: 150 });
    // Some servers have the word for it, and nothing in it.
    expect(read({ choices: [], usage: { prompt_tokens: 300, completion_tokens: 20, total_tokens: 320, prompt_tokens_details: null } })).toMatchObject({ fresh: 300, cached: 0, kept: 0 });
    expect(read({ usage: { prompt_tokens: 300, completion_tokens: 20, total_tokens: 1_320 } }).output).toBe(1_020);
  });

  it("works out an answer that was cut off from its length", () => {
    const count = counter();
    for (const piece of [{ choices: [{ delta: { content: "x".repeat(300) } }] }, { choices: [{ delta: { tool_calls: [{ function: { arguments: "y".repeat(100) } }] } }] }]) countWords(count, piece);
    expect(usedIn(count, 8_000)).toEqual({ fresh: 2_000, cached: 0, kept: 0, keptLong: 0, output: 100 });
  });
});

describe("what it cost", () => {
  it("is worked out from the price list, or taken from whoever says it exactly", () => {
    const count = counter();
    countWords(count, { usage: { prompt_tokens: 1_000_000, completion_tokens: 100_000, total_tokens: 1_100_000 } });
    recordUsage(brain({}), count, 0, 10, true);
    expect(spentThisMonth()).toBe(3_000_000);
    countWords(count, { usage: { prompt_tokens: 1_000_000, completion_tokens: 100_000, total_tokens: 1_100_000, cost: 0.5 } });
    recordUsage(brain({ id: "openrouter" }), count, 0, 10, true);
    expect(spentThisMonth()).toBe(3_500_000);
  });

  it("has in it what a company takes for storing a question", () => {
    const said = (usage: object) => { const count = counter(); countWords(count, usage); return count; };
    const cost = (one: Partial<Brain>, usage: object) => { run("DELETE FROM model_usage"); recordUsage(brain(one), said(usage), 0, 10, true); return spentThisMonth(); };
    const openai = (cached_tokens: number, ttl_30m_tokens: number, ttl_12h_tokens: number) => ({
      type: "response.completed",
      response: { usage: { input_tokens: 12_000, input_tokens_details: { cached_tokens, cache_write_tokens: ttl_30m_tokens + ttl_12h_tokens, cache_write_tokens_details: { ttl_30m_tokens, ttl_12h_tokens } }, output_tokens: 0 } },
    });
    // 1.515 cents: worked out by OpenAI itself, in its guide.
    expect(cost({ price: { input: 1, output: 5, cached: 0.1 } }, openai(4_000, 3_000, 4_000))).toBe(15_150);
    expect(cost({}, openai(0, 12_000, 0))).toBe(30_000);

    const anthropic = { usage: { input_tokens: 0, cache_creation_input_tokens: 2_000, cache_creation: { ephemeral_5m_input_tokens: 1_000, ephemeral_1h_input_tokens: 1_000 }, output_tokens: 0 } };
    expect(cost({ id: "anthropic", price: { input: 4, output: 20, cached: 0.2 } }, anthropic)).toBe(5_000 + 8_000);
  });

  it("is a quarter more for everything new at Google, once Google takes it", () => {
    const answer = { choices: [], usage: { prompt_tokens: 12_000, completion_tokens: 0, total_tokens: 12_000, prompt_tokens_details: { cached_tokens: 2_000 } } };
    const cost = (model: string) => {
      const count = counter();
      countWords(count, answer);
      run("DELETE FROM model_usage");
      recordUsage(brain({ id: "google", model, price: { input: 1.5, output: 7.5, cached: 0.075 } }), count, 0, 10, true);
      return spentThisMonth();
    };
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2027, 0, 11, 12) });
    try {
      expect(cost("gemini-4-hydrogen")).toBe(15_000 + 150);
      vi.setSystemTime(Date.UTC(2027, 0, 12, 12));
      expect(cost("gemini-4-hydrogen")).toBe(18_750 + 150);
      expect(cost("gemini-helium")).toBe(18_750 + 150);
      expect(cost("gemini-3.8-flash")).toBe(15_000 + 150);
    } finally { vi.useRealTimers(); }
  });

  it("is nothing on this computer and in a plan", () => {
    const count = counter();
    countWords(count, { usage: { prompt_tokens: 1_000_000, completion_tokens: 100_000, total_tokens: 1_100_000 } });
    recordUsage(brain({ id: "local", local: true, name: "Granite 4", price: null }), count, 0, 10, true);
    recordUsage(brain({ id: "chatgpt", name: "GPT-6 Sol", price: null }), count, 0, 10, true);
    expect(spentThisMonth()).toBe(0);
    expect(monthSoFar()).toMatchObject({ cost: 0, unpriced: 0 });
    expect(monthSoFar().by.map(({ name }) => name)).toContain("GPT-6.2 Sol from your ChatGPT plan");
  });

  it("counts for the limit like the dearest one if nobody told us the price, and says that it isn't known", () => {
    const count = counter();
    countWords(count, { usage: { prompt_tokens: 100_000, completion_tokens: 10_000, total_tokens: 110_000 } });
    recordUsage(brain({ model: "gpt-7-new", name: "GPT-7", price: null }), count, 0, 10, true);
    // The dearest known one of OpenAI takes 10 and 50 dollars.
    expect(spentThisMonth()).toBe(1_500_000);
    expect(monthSoFar()).toEqual({ cost: 0, unpriced: 1, by: [{ brain: "openai", name: "gpt-7-new from OpenAI", questions: 1, cost: null }] });
  });

  it("is shown for each brain, the most used one first", () => {
    const count = counter();
    countWords(count, { usage: { prompt_tokens: 100_000, completion_tokens: 0, total_tokens: 100_000 } });
    recordUsage(brain({}), count, 0, 10, true);
    for (let i = 0; i < 2; i += 1) recordUsage(brain({ id: "local", local: true, model: "switchyard/granite4-tiny-h", price: null }), count, 0, 10, true);
    expect(monthSoFar()).toEqual({ cost: 0.2, unpriced: 0, by: [
      { brain: "local", name: "Granite 4 on this computer", questions: 2, cost: 0 },
      { brain: "openai", name: "GPT-6.2 Sol from OpenAI", questions: 1, cost: 0.2 },
    ] });
  });

  it("begins again with every month", () => {
    const count = counter();
    countWords(count, { usage: { prompt_tokens: 100_000, completion_tokens: 0, total_tokens: 100_000 } });
    recordUsage(brain({}), count, 0, 10, true);
    run("UPDATE model_usage SET at = ?", new Date(new Date().getFullYear(), new Date().getMonth(), 0).getTime());
    expect(spentThisMonth()).toBe(0);
  });
});
