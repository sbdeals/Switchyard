import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { COMPANIES, companyModels, costOf, dearest, isCompany, perQuestion, whoseKey, whyNot, type Company } from "./clouds";

const answers: Record<string, { status?: number; body: unknown }> = {};
const asked: { method: string; url: string; headers: http.IncomingHttpHeaders }[] = [];
const server = http.createServer((req, res) => {
  asked.push({ method: req.method!, url: req.url!, headers: req.headers });
  const { status = 200, body } = answers[req.url!.split("?")[0]] ?? { status: 404, body: { error: { message: "no such thing" } } };
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
afterAll(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => {
  for (const key of Object.keys(answers)) delete answers[key];
  asked.length = 0;
  Object.assign(COMPANIES.openai, { base: `${base}/openai/v1` });
  Object.assign(COMPANIES.anthropic, { base: `${base}/anthropic` });
  Object.assign(COMPANIES.google, { base: `${base}/google/openai` });
  Object.assign(COMPANIES.openrouter, { base: `${base}/openrouter` });
});

describe("what a question costs", () => {
  it("is counted with the price for words read before, written down and new", () => {
    const price = { input: 4, output: 20, cached: 0.2 };
    expect(costOf(price, { fresh: 1_000, cached: 10_000, kept: 0, keptLong: 0, output: 500 })).toBe(4_000 + 2_000 + 10_000);
    expect(costOf(price, { fresh: 0, cached: 0, kept: 1_000, keptLong: 1_000, output: 0 })).toBe(5_000 + 8_000);
  });

  it("knows that some get dearer when much is asked at once", () => {
    const price = { input: 0.1, output: 0.5, cached: 0.01, long: { from: 100_000, input: 0.5, output: 2.5, cached: 0.05 } };
    expect(costOf(price, { fresh: 90_000, cached: 0, kept: 0, keptLong: 0, output: 1_000 })).toBe(9_000 + 500);
    expect(costOf(price, { fresh: 90_000, cached: 20_000, kept: 0, keptLong: 0, output: 1_000 })).toBe(45_000 + 1_000 + 2_500);
  });

  it("is told in advance for a usual question", () => {
    expect(perQuestion({ input: 4, output: 20, cached: 0.2 })).toBeCloseTo(0.081, 3);
    expect(perQuestion(null)).toBeNull();
  });

  it("is never guessed too low when a price isn't known", () => {
    expect(dearest("openai")).toEqual({ input: 10, output: 50, cached: 1 });
    expect(dearest("anthropic").output).toBe(75);
    expect(dearest("custom")).toBeNull();
  });
});

describe("a company", () => {
  it("is one of ours, whatever a page sends", () => {
    expect(["openai", "constructor", "__proto__", "", null, 7].map(isCompany)).toEqual([true, false, false, false, false, false]);
  });

  it("can be told from the look of its key", () => {
    expect(["sk-ant-api03-x", "sk-or-v1-x", "AIzaSyx", "AQ.Ab8x", "sk-proj-x", "something else"].map(whoseKey)).toEqual(["anthropic", "openrouter", "google", "google", "openai", null]);
  });
});

describe("the models of a company", () => {
  it("come from its own list, the known ones first, with what they cost", async () => {
    answers["/openai/v1/models"] = { body: { data: ["gpt-6-luna", "gpt-6.2-sol", "gpt-6.2-sol-2026-11-02", "gpt-6.3-astra", "gpt-image-2", "gpt-7-nova", "gpt-6-realtime", "text-embedding-4", "whisper-2"].map((id) => ({ id, object: "model" })) } };
    const models = await companyModels("openai", "sk-1");
    expect(asked[0].headers.authorization).toBe("Bearer sk-1");
    expect(models.map(({ id }) => id)).toEqual(["gpt-6.2-sol", "gpt-6.3-astra", "gpt-6-luna", "gpt-7-nova"]);
    expect(models[0]).toMatchObject({ name: "GPT-6.2 Sol", recommended: true, vision: true, maxOutput: 128_000, price: { input: 2 } });
    expect(models[3]).toMatchObject({ name: "gpt-7-nova", price: null });
  });

  it("tell Anthropic's own numbers", async () => {
    answers["/anthropic/v1/models"] = { body: { data: [
      { id: "claude-opus-5-6", display_name: "Claude Opus 5.6", max_input_tokens: 1_000_000, max_tokens: 128_000, capabilities: { image_input: { supported: true } } },
      { id: "claude-haiku-4-5-20251001", display_name: "Claude Haiku 4.5", max_input_tokens: 200_000, max_tokens: 64_000, capabilities: { image_input: { supported: true } } },
      { id: "claude-novel-9", display_name: "Claude Novel 9", max_input_tokens: 2_000_000, max_tokens: 256_000 },
    ] } };
    const models = await companyModels("anthropic", "key");
    expect(asked[0].headers).toMatchObject({ "x-api-key": "key", "anthropic-version": "2023-06-01" });
    expect(models[0]).toMatchObject({ id: "claude-opus-5-6", recommended: true, price: { input: 4, output: 20 } });
    expect(models.find(({ id }) => id === "claude-haiku-4-5-20251001")).toMatchObject({ name: "Claude Haiku 4.5", price: { input: 1, output: 5 }, maxOutput: 64_000, contextLength: 200_000 });
    expect(models.find(({ id }) => id === "claude-novel-9")).toMatchObject({ price: null, maxOutput: 256_000, contextLength: 2_000_000 });
  });

  it("tell Google's own numbers", async () => {
    answers["/google/models"] = { body: { models: [
      { name: "models/gemini-4-hydrogen", displayName: "Gemini 4 Hydrogen", inputTokenLimit: 1_048_576, outputTokenLimit: 65_536, supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-4-hydrogen-image", displayName: "Picture", supportedGenerationMethods: ["generateContent"] },
      { name: "models/embedding-7", supportedGenerationMethods: ["embedContent"] },
    ] } };
    const models = await companyModels("google", "AIza1");
    expect(asked[0].headers["x-goog-api-key"]).toBe("AIza1");
    expect(asked[0].url).not.toContain("AIza1");
    expect(models.map(({ id }) => id)).toEqual(["gemini-4-hydrogen"]);
    expect(models[0]).toMatchObject({ recommended: true, contextLength: 1_048_576 });
  });

  it("of OpenRouter are the ones that can use tools, with their price", async () => {
    const model = (id: string, more: object = {}) => ({ id, name: `Maker: ${id}`, context_length: 1_000_000, architecture: { input_modalities: ["text", "image"] }, pricing: { prompt: "0.000004", completion: "0.00002", input_cache_read: "0.0000002" }, top_provider: { max_completion_tokens: 128_000 }, supported_parameters: ["tools"], ...more });
    answers["/openrouter/models"] = { body: { data: [
      model("anthropic/claude-opus-5.6"), model("anthropic/claude-opus-5.6:batch"), model("x/no-tools", { supported_parameters: [] }), model("x/short", { context_length: 32_000 }),
      model("openrouter/auto", { pricing: { prompt: "-1", completion: "-1" } }), model("x/free:free", { pricing: { prompt: "0", completion: "0" } }),
    ] } };
    answers["/openrouter/key"] = { body: { data: { label: "k" } } };
    const models = await companyModels("openrouter", "sk-or");
    expect(models.map(({ id }) => id)).toEqual(["anthropic/claude-opus-5.6", "openrouter/auto", "x/free:free"]);
    expect(models[0]).toMatchObject({ price: { input: 4, output: 20, cached: 0.2 }, recommended: true, vision: true });
    expect(models[1].price).toBeNull();
    expect(models[2].price).toEqual({ input: 0, output: 0, cached: 0 });
  });

  it("can't be read with a wrong key, and it says so", async () => {
    answers["/openai/v1/models"] = { status: 401, body: { error: { message: "Incorrect API key provided: sk-n*****-key.", code: "invalid_api_key" } } };
    await expect(companyModels("openai", "sk-not-a-key")).rejects.toThrow("OpenAI didn't accept this key.");
    answers["/openrouter/models"] = { body: { data: [] } };
    answers["/openrouter/key"] = { status: 401, body: { error: { message: "Missing Authentication header", code: 401 } } };
    await expect(companyModels("openrouter", "x")).rejects.toThrow("OpenRouter didn't accept this key.");
  });
});

describe("why it didn't answer, in the owner's words", () => {
  const cases: [Company, number, string, string, RegExp][] = [
    ["openai", 401, "Incorrect API key provided", "auth", /didn't accept this key/],
    ["google", 400, "API key not valid. Please pass a valid API key.", "auth", /didn't accept this key/],
    ["openai", 429, "You exceeded your current quota, please check your plan and billing details. insufficient_quota", "billing", /no money left.*OpenAI/],
    ["anthropic", 400, "Your credit balance is too low to access the Anthropic API.", "billing", /no money left.*Anthropic/],
    ["openrouter", 402, "Insufficient credits", "billing", /no money left.*OpenRouter/],
    ["google", 429, "You exceeded your current quota, please check your plan and billing details.", "rate_limit", /reached its limit/],
    ["openai", 429, "Rate limit reached for requests", "rate_limit", /too much at once/],
    ["openai", 403, "Country, region, or territory not supported", "region", /from where this computer is/],
    ["openai", 403, "Project `proj_1` does not have access to model `gpt-9`", "model_not_found", /may not use this model/],
    ["openai", 404, "The model `x` does not exist", "model_not_found", /doesn't have this model/],
    ["anthropic", 529, "Overloaded", "overloaded", /has too much to do/],
    ["openai", 500, "oops", "failed", /has a problem/],
    ["anthropic", 400, "prompt is too long: 210000 tokens > 200000 maximum", "context_overflow", /too long/],
    ["openai", 400, "This model's maximum context length is 272000 tokens.", "context_overflow", /too long/],
    ["openai", 400, "Invalid value: 'xhigh'.", "failed", /didn't understand/],
  ];
  it.each(cases)("%s %d %s", (id, status, said, code, sentence) => {
    const why = whyNot(status, said, COMPANIES[id].name);
    expect(why.code).toBe(code);
    expect(why.text).toMatch(sentence);
  });

  it("writes somebody's own server small inside a sentence", () => {
    const own = (status: number) => whyNot(status, "", "Your own server").text;
    expect(own(402)).toBe("There is no money left on your account at your own server. Add some there, and it goes on.");
    expect(own(429)).toBe("That was too much at once for your own server. Try again in a minute.");
    expect(own(404)).toMatch(/^Your own server doesn't have this model/);
  });
});
