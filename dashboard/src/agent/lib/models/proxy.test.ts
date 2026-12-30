import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const local = vi.hoisted(() => ({ ready: null as null | (() => Promise<void>), read: [] as string[], letters: 0, hints: "", why: { text: "Granite 4 ran out of memory. It wakes up again when there is room.", again: true } }));
const at = vi.hoisted(() => ({ url: "" }));
vi.mock("server-only", () => ({}));
vi.mock("@/agent/lib/peers", () => ({ peerUpstream: vi.fn() }));
vi.mock("./engines", () => ({ ENGINES: { own: { chat: async () => `${at.url}/engine/v1` } } }));
vi.mock("./local", () => ({
  localReady: async () => { await local.ready?.(); },
  newLetters: (parts: { letters: number }[]) => (local.letters = parts.reduce((sum, one) => sum + one.letters, 0)),
  readsHere: () => 100, readingMs: (letters: number, reads: number) => letters / 3.9 / reads * 1_000,
  hasRead: (parts: { hash: string }[]) => { local.read = parts.map(({ hash }) => hash); }, wordsReadAhead: () => null, whyItFailed: async () => local.why,
}));
vi.mock("./hints", async (original) => ({ ...(await original<object>()), hintsFor: async () => local.hints }));
vi.mock("./first-words", () => ({ known: (system: string) => ({ hash: `words of ${system}` }) }));
import { peerUpstream } from "@/agent/lib/peers";
import { all } from "../core/db";
import { Refusal } from "../core/route";
import { changeSettings, DEFAULT_SETTINGS } from "../core/settings";
import { putSecret, takeSecret } from "../core/vault";
import { chosenBrain, modelKey } from "./brain";
import { DEFAULT_OPTIONS } from "./options";
import { COMPANIES } from "./clouds";
import { forgetPlan, PLACES } from "./plan";
import { forgetRelay, think } from "./proxy";
import { brainState, forgetState, recentBrainProblem, stopOutside } from "./state";
import type { Chosen } from "./types";

interface Seen { path: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> & { messages?: unknown[] }; gone: boolean }
const seen: Seen[] = [];
let reply: (res: http.ServerResponse, one: Seen) => void = () => {};
const server = http.createServer(async (req, res) => {
  let body = "";
  for await (const piece of req) body += piece;
  const form = req.headers["content-type"]?.includes("form");
  const one: Seen = { path: req.url!, headers: req.headers, body: form ? {} : JSON.parse(body || "{}") as Seen["body"], gone: false };
  seen.push(one);
  res.on("close", () => { one.gone = !res.writableEnded; });
  if (req.url === "/oauth/token") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: token(3_600), refresh_token: "r2" }));
  reply(res, one);
});
const json = (body: unknown, status = 200, headers = {}) => (res: http.ServerResponse) => { res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body)); };
const stream = (...pieces: unknown[]) => (res: http.ServerResponse) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const piece of pieces) res.write(`data: ${JSON.stringify(piece)}\n\n`);
  res.end("data: [DONE]\n\n");
};
const chatPiece = (content: string, usage?: object) => ({ choices: usage ? [] : [{ delta: { content } }], ...(usage ? { usage } : {}) });
const token = (inSeconds: number) => `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1_000) + inSeconds, "https://api.openai.com/auth": { chatgpt_account_id: "acc-1" }, n: Math.random() })).toString("base64url")}.s`;

const PRICE = { input: 4, output: 20, cached: 0.2 };
const opus: Chosen = { model: "claude-opus-5-6", name: "Claude Opus 5.6", contextLength: 1_000_000, maxOutput: 128_000, vision: true, price: PRICE };
const gpt: Chosen = { model: "gpt-6.2-sol", name: "GPT-6.2 Sol", contextLength: 1_050_000, maxOutput: 128_000, vision: true, price: { input: 2, output: 10, cached: 0.1 } };
const kimi: Chosen = { model: "moonshotai/kimi", name: "Kimi", contextLength: 200_000, maxOutput: 16_000, vision: false, price: { input: 1, output: 2, cached: 0.1 } };
const granite: Chosen = { model: "switchyard/granite", name: "Granite 4", contextLength: 65_536, maxOutput: 4_096, vision: false, price: null, engine: "own", from: "granite4:tiny-h" };

const choose = (id: "local" | "anthropic" | "openai" | "openrouter" | "chatgpt" | "custom", chosen: Chosen, more: object = {}) =>
  changeSettings("brain", { id, model: chosen.model, choices: { [id]: chosen }, ...more });
const CHAT = "v1/chat/completions";
const CLAUDE = "anthropic/v1/messages";
const post = (path: string, body: object, { signal, headers = {} }: { signal?: AbortSignal; headers?: Record<string, string> } = {}) =>
  think(new Request(`http://door/${path}`, { method: "POST", body: JSON.stringify(body), signal, headers: { authorization: "Bearer the-door-key", ...headers } }), path);
const hello = { messages: [{ role: "system", content: "You" }, { role: "user", content: "Hello" }] };
const refusal = async (response: Response) => { const { error } = await response.json() as { error: { message: string; code: string } }; return [response.status, error.code, error.message]; };
/** Only the number and the kind. */
const kind = async (response: Response) => (await refusal(response)).slice(0, 2);
/** It is counted once the answer is over. */
const heard = async (response: Response) => { const text = await response.text(); await new Promise((resolve) => setTimeout(resolve, 5)); return text; };
const used = () => all<{ brain: string; model: string; input_tokens: number; output_tokens: number; cost_micros: number | null; ok: number }>("SELECT brain, model, input_tokens, output_tokens, cost_micros, ok FROM model_usage ORDER BY id").map((row) => ({ ...row }));
const line = () => { const { stage, text } = brainState(); return `${stage}: ${text}`; };

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  at.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  COMPANIES.openai.base = `${at.url}/openai/v1`;
  COMPANIES.anthropic.base = `${at.url}/anthropic`;
  COMPANIES.openrouter.base = `${at.url}/router`;
  Object.assign(PLACES, { signIn: at.url, answers: `${at.url}/codex` });
});
afterAll(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => {
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "for-tests-only-0123456789abcdef");
  vi.spyOn(console, "error").mockImplementation(() => {});
  all("DELETE FROM model_usage");
  all("DELETE FROM secrets");
  forgetRelay();
  forgetState();
  forgetPlan();
  changeSettings("brain", { ...DEFAULT_SETTINGS.brain, choices: { local: undefined, anthropic: undefined, openai: undefined, openrouter: undefined, custom: undefined, chatgpt: undefined } });
  Object.assign(local, { ready: null, read: [], hints: "", why: { text: "Granite 4 ran out of memory. It wakes up again when there is room.", again: true } });
  seen.length = 0;
  reply = json({ choices: [{ message: { content: "Hi" } }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
  putSecret("brain.anthropic", "sk-ant-real");
  putSecret("brain.openai", "sk-openai-real");
  putSecret("brain.openrouter", "sk-or-real");
});

describe("a question to a company", () => {
  it("goes out with the owner's key and model, and is counted", async () => {
    choose("openrouter", kimi);
    reply = stream(chatPiece("Hel"), chatPiece("lo ä€"), chatPiece("", { prompt_tokens: 1_000, completion_tokens: 50, total_tokens: 1_050, prompt_tokens_details: { cached_tokens: 400 } }));
    const answer = await post(CHAT, { ...hello, model: "the/dearest", stream: true, max_tokens: 65_000 });
    expect(answer.status).toBe(200);
    expect(answer.headers.get("content-type")).toBe("text/event-stream");
    expect(await answer.text()).toMatch(/Hel.*lo ä€.*\[DONE\]/s);
    const [{ path, headers, body }] = seen;
    expect(path).toBe("/router/chat/completions");
    expect(headers.authorization).toBe("Bearer sk-or-real");
    expect(JSON.stringify(headers)).not.toContain("the-door-key");
    expect(body).toMatchObject({ model: "moonshotai/kimi", max_tokens: 16_000, stream: true, stream_options: { include_usage: true } });
    expect(used()).toEqual([{ brain: "openrouter", model: "moonshotai/kimi", input_tokens: 1_000, output_tokens: 50, cost_micros: 600 + 40 + 100, ok: 1 }]);
    expect(line()).toBe("ready: Kimi from OpenRouter is ready.");
  });

  it("speaks to each company in its own way", async () => {
    choose("anthropic", opus);
    reply = json({ content: [], usage: { input_tokens: 10, output_tokens: 5 } });
    await heard(await post(CLAUDE, { ...hello, model: opus.model, max_tokens: 400_000 }, { headers: { "anthropic-version": "2023-06-01", "anthropic-beta": "interleaved-thinking-2025-05-14" } }));
    expect(seen[0]).toMatchObject({ path: "/anthropic/v1/messages", headers: { "x-api-key": "sk-ant-real", "anthropic-version": "2023-06-01", "anthropic-beta": "interleaved-thinking-2025-05-14" }, body: { max_tokens: 128_000 } });
    expect(seen[0].headers.authorization).toBeUndefined();
    choose("openai", gpt);
    reply = json({ output: [], usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 0 } } });
    await heard(await post("v1/responses", { model: gpt.model, input: "Hello" }));
    expect(seen[1]).toMatchObject({ path: "/openai/v1/responses", body: { model: "gpt-6.2-sol", store: false } });
    expect((await post("v1/embeddings", {})).status).toBe(404);
    expect((await post("constructor", {})).status).toBe(404);
    expect(seen).toHaveLength(2);
  });

  it("lets a program use a cheaper model of the same company, never a dearer or an unknown one", async () => {
    choose("anthropic", opus);
    for (const model of ["claude-haiku-5-5", "claude-sonnet-5-6", "claude-fable-5-2", "claude-of-tomorrow"]) await heard(await post(CLAUDE, { ...hello, model }));
    expect(seen.map(({ body }) => body.model)).toEqual(["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6", "claude-opus-5-6"]);
    expect(used().map(({ model }) => model)).toEqual(["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6", "claude-opus-5-6"]);
  });

  it("answers programs of a company whose key is there, also while another one is the brain", async () => {
    choose("openai", gpt);
    expect(await refusal(await post("v1/messages", { ...hello, model: "claude-opus-5-6" }))).toEqual([401, "no_key", "There is no key for Anthropic yet. Enter one under Brain."]);
    changeSettings("brain", { choices: { anthropic: opus } });
    await heard(await post("v1/messages", { ...hello, model: "claude-fable-5-2" }));
    expect(seen[0]).toMatchObject({ path: "/anthropic/v1/messages", body: { model: "claude-opus-5-6" } });
    // What such a program does isn't what the assistant does.
    expect(line()).toBe("ready: GPT-6.2 Sol from OpenAI is ready.");
    // Nothing leaves the computer while a model on it is the brain.
    choose("local", granite);
    expect(await refusal(await post("v1/messages", { ...hello, model: "claude-opus-5-6" }))).toEqual([409, "stays_here", "Everything stays on this computer right now, so Anthropic can't be asked. That can be changed under Brain."]);
    expect(seen).toHaveLength(1);
  });

  it("counts tokens for a program without counting that as a question", async () => {
    choose("anthropic", opus);
    reply = json({ input_tokens: 12 });
    expect(await (await post("v1/messages/count_tokens", { ...hello, model: opus.model, max_tokens: 5, stream: true })).json()).toEqual({ input_tokens: 12 });
    expect(seen[0].path).toBe("/anthropic/v1/messages/count_tokens");
    expect(Object.keys(seen[0].body).sort()).toEqual(["messages", "model"]);
    expect(used()).toEqual([]);
  });

  it("tells programs which model there is", async () => {
    expect(await (await think(new Request("http://door/v1/models"), "v1/models")).json()).toEqual({ object: "list", data: [] });
    choose("local", granite);
    expect(await (await think(new Request("http://door/v1/models"), "v1/models")).json()).toEqual({ object: "list", data: [{ id: "switchyard/granite", object: "model", owned_by: "switchyard", context_length: 65_536 }] });
  });

  it("ends the question when whoever asked is gone, and counts what was written until then", async () => {
    choose("openrouter", kimi);
    reply = (res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(`data: ${JSON.stringify(chatPiece("x".repeat(400)))}\n\n`); };
    const leave = new AbortController();
    const answer = await post(CHAT, { ...hello, stream: true }, { signal: leave.signal });
    const reader = answer.body!.getReader();
    await reader.read();
    expect(line()).toBe("answering: Kimi is answering.");
    leave.abort();
    await vi.waitFor(() => expect(seen[0].gone).toBe(true));
    await vi.waitFor(() => expect(used()).toMatchObject([{ output_tokens: 100, ok: 0 }]));
    expect(recentBrainProblem()).toBeNull();
    expect(line()).toBe("ready: Kimi from OpenRouter is ready.");
  });
});

describe("the limit for a month", () => {
  const spend = (dollars: number) => all("INSERT INTO model_usage (at, brain, model, local, input_tokens, output_tokens, cost_micros, ms, ok) VALUES (?, 'anthropic', 'claude-opus-5-6', 0, 1, 1, ?, 1, 1)", Date.now(), Math.round(dollars * 1_000_000));

  it("stops at the limit, with a sentence that says what to do", async () => {
    choose("anthropic", opus, { monthlyLimit: 5 });
    spend(5.01);
    expect(await refusal(await post(CLAUDE, { ...hello, model: opus.model }))).toEqual([402, "limit", "Your limit of $5 for this month is used up. Raise it under Brain, or switch to a model on this computer."]);
    expect(seen).toEqual([]);
    expect(recentBrainProblem()).toMatch(/^Your limit of \$5/);
    expect(line()).toMatch(/^refused: Your limit of \$5/);
    // A model on this computer costs nothing.
    choose("local", granite);
    expect(await heard(await post(CHAT, hello))).toMatch(/Hi/);
  });

  it("doesn't let one long answer go over it", async () => {
    choose("anthropic", opus, { monthlyLimit: 5 });
    spend(4.9);
    reply = json({ content: [], usage: { input_tokens: 1, output_tokens: 1 } });
    await heard(await post(CLAUDE, { ...hello, model: opus.model, max_tokens: 128_000 }));
    const { max_tokens } = seen[0].body as { max_tokens: number };
    expect(max_tokens).toBeGreaterThan(4_900);
    expect(max_tokens).toBeLessThanOrEqual(5_000);
    spend(0.09);
    expect(await refusal(await post(CLAUDE, { ...hello, model: opus.model }))).toEqual([402, "limit", "The next question could cost more than what is left of your limit of $5 for this month. Raise it under Brain, or switch to a model on this computer."]);
  });

  it("doesn't spend the same money twice when two ask at the same time", async () => {
    choose("anthropic", opus, { monthlyLimit: 5 });
    spend(4.8);
    const answers: http.ServerResponse[] = [];
    reply = (res) => { answers.push(res); };
    const first = post(CLAUDE, { ...hello, model: opus.model });
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    const second = post(CLAUDE, { ...hello, model: opus.model });
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    expect(seen[1].body.max_tokens as number).toBeLessThan((seen[0].body.max_tokens as number) - 7_000);
    expect(await kind(await post(CLAUDE, { ...hello, system: "x".repeat(150_000), model: opus.model }))).toEqual([402, "limit"]);
    for (const res of answers) json({ content: [], usage: { input_tokens: 1, output_tokens: 1 } })(res);
    for (const answer of [first, second]) await heard(await answer);
  });

  it("isn't frightened by a picture", async () => {
    choose("anthropic", opus, { monthlyLimit: 5 });
    spend(4.5);
    const picture = { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo".repeat(200_000) } }] };
    expect(await heard(await post(CLAUDE, { model: opus.model, messages: [picture] }))).toMatch(/Hi/);
  });

  it("says so as soon as an answer has used it up", async () => {
    choose("anthropic", opus, { monthlyLimit: 5 });
    spend(4.9);
    reply = json({ content: [], usage: { input_tokens: 40_000, output_tokens: 5_000 } });
    await heard(await post(CLAUDE, { ...hello, model: opus.model }));
    expect(line()).toMatch(/^refused: Your limit of \$5 for this month is used up\./);
  });
});

describe("when a brain refuses", () => {
  const asks = async (status: number, said: unknown, headers = {}) => {
    choose("anthropic", opus);
    reply = json(said, status, headers);
    return post(CLAUDE, { ...hello, model: opus.model });
  };

  it("says so for a wrong key, until something changes", async () => {
    const answer = await asks(401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } });
    expect(await refusal(answer)).toEqual([401, "auth", "Anthropic didn't accept this key. Enter another one under Brain."]);
    expect(line()).toBe("refused: Anthropic didn't accept this key. Enter another one under Brain.");
    expect(recentBrainProblem()).toBe("Anthropic didn't accept this key. Enter another one under Brain.");
    expect(used()).toEqual([]);
    reply = json({ content: [], usage: { input_tokens: 10, output_tokens: 5 } });
    await heard(await post(CLAUDE, { ...hello, model: opus.model }));
    expect(line()).toBe("ready: Claude Opus 5.6 from Anthropic is ready.");
  });

  it("doesn't let the assistant try again and again when there is no money left", async () => {
    expect(await kind(await asks(400, { error: { message: "Your credit balance is too low to access the Anthropic API." } }))).toEqual([402, "billing"]);
    expect(line()).toBe("refused: There is no money left on your account at Anthropic. Add some there, and it goes on.");
  });

  it("passes on how long to wait when it was too much at once", async () => {
    const answer = await asks(429, { error: { message: "rate limited" } }, { "retry-after": "17" });
    expect(answer.headers.get("retry-after")).toBe("17");
    expect(await kind(answer)).toEqual([429, "rate_limit"]);
    expect(line()).toBe("failing: That was too much at once for Anthropic. Try again in a minute.");
    expect(recentBrainProblem()).toMatch(/too much at once for Anthropic/);
  });

  it("keeps the words the assistant shortens a conversation for", async () => {
    expect(await refusal(await asks(400, { error: { message: "prompt is too long: 1000001 tokens > 1000000 maximum" } }))).toEqual([400, "context_overflow", "prompt is too long: 1000001 tokens > 1000000 maximum"]);
  });

  it("notices when nobody is there", async () => {
    choose("custom", { ...kimi, price: null }, { url: "http://127.0.0.1:9/v1" });
    expect(await refusal(await post(CHAT, hello))).toEqual([503, "unreachable", "Your own server can't be reached right now. Is it switched on, and can this computer reach it?"]);
    expect(recentBrainProblem()).toMatch(/^Your own server can't be reached/);
  });

  it("notices a problem in the middle of an answer", async () => {
    choose("openrouter", kimi);
    reply = stream(chatPiece("Hel"), { error: { code: 502, message: "Insufficient credits" }, choices: [{ delta: { content: "" }, finish_reason: "error" }] });
    expect(await (await post(CHAT, { ...hello, stream: true })).text()).toMatch(/Insufficient credits/);
    expect(line()).toBe("refused: There is no money left on your account at OpenRouter. Add some there, and it goes on.");
    expect(used()).toMatchObject([{ ok: 0 }]);
    reply = (res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(`data: ${JSON.stringify(chatPiece("Hel"))}\n\n`); setTimeout(() => res.destroy(), 20); };
    await expect((await post(CHAT, { ...hello, stream: true })).text()).rejects.toThrow();
    await vi.waitFor(() => expect(used()).toHaveLength(2));
    expect(recentBrainProblem()).toBe("Kimi stopped in the middle of the answer.");
  });

  it("says what is missing when nothing is chosen or there is no key", async () => {
    expect(await refusal(await post(CHAT, hello))).toEqual([409, "no_brain", "No brain is chosen yet. Choose one under Brain."]);
    choose("anthropic", opus);
    all("DELETE FROM secrets");
    expect(await refusal(await post(CLAUDE, hello))).toEqual([401, "no_key", "There is no key for Anthropic yet. Enter one under Brain."]);
    expect(line()).toMatch(/^refused: There is no key/);
    expect(await kind(await think(new Request("http://door/x", { method: "POST", body: "{" }), CHAT))).toEqual([400, "failed"]);
  });
});

describe("a brain that says the owner's key again", () => {
  it("binds a helper's Responses route to the chosen custom model and address without forwarding other credentials", async () => {
    const model = { ...gpt, supportsResponses: true, price: null };
    const url = `${at.url}/custom/v1`;
    choose("custom", model, { url });
    const path = `${chosenBrain()!.responsesPath}/responses`;
    const body = { input: "Read the project", model: gpt.model, tools: [{ type: "custom", name: "apply_patch" }], stream: true };
    reply = stream({ type: "response.completed", response: { output: [] } });
    await heard(await post(path, body, { headers: { cookie: "private", "x-api-key": "ambient" } }));
    expect(seen[0]).toMatchObject({ path: "/custom/v1/responses", body: { ...body, store: false } });
    for (const header of ["authorization", "cookie", "x-api-key"]) expect(seen[0].headers[header]).toBeUndefined();
    putSecret(`brain.custom:${url}`, "own-key");
    await heard(await post(path, body));
    expect(seen[1].headers.authorization).toBe("Bearer own-key");
    expect(await kind(await post(path, { ...body, model: "different" }))).toEqual([409, "changed"]);
    choose("custom", model, { url: `${at.url}/other/v1` });
    expect(await kind(await post(path, body))).toEqual([409, "changed"]);
    choose("openai", gpt);
    expect(await kind(await post(path, body))).toEqual([409, "changed"]);
    expect(seen).toHaveLength(2);
  });

  const KEY = "own-7Hq2mZ9xT4";
  const own = (key: string) => {
    const url = `${at.url}/own`;
    choose("custom", { ...kimi, price: null }, { url });
    putSecret(`brain.custom:${url}`, key);
  };
  /** In two parts, the second one begins in the middle of the last piece. */
  const torn = (...pieces: unknown[]) => (res: http.ServerResponse) => {
    const text = pieces.map((piece) => `data: ${JSON.stringify(piece)}\n\n`).join("");
    res.writeHead(200, { "content-type": "text/event-stream" }).write(text.slice(0, -25));
    setTimeout(() => res.end(text.slice(-25)), 20);
  };
  const asks = async (path = CHAT, body: object = hello) => (await post(path, { ...body, stream: true })).text();

  it("tells nobody when it turns a question down, and not Switchyard's log either", async () => {
    own(KEY);
    for (const status of [400, 418, 422, 500]) {
      for (const said of [`Got a bad request, sent with ${KEY}.`, `{"headers":{"X-Key":"${KEY}"}}`, `/v1?k=${KEY}#x`]) {
        reply = json({ error: { message: said } }, status);
        expect(await refusal(await post(CHAT, hello))).toEqual([status, "failed", said.replace(KEY, "***")]);
        reply = json({ detail: said }, status);
        expect(await refusal(await post(CHAT, hello))).toEqual([status, "failed", said.replace(KEY, "***")]);
      }
    }
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).toContain("Got a bad request, sent with ***.");
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(KEY);
  });

  it("tells nobody in the middle of an answer either, in whatever way it speaks", async () => {
    own(KEY);
    const wrong = `No more for ${KEY}, "${KEY}"`;
    reply = torn(chatPiece("Hel"), { error: { message: wrong, code: 7, keys: { [KEY]: "wrong" } } });
    expect(await asks()).toBe(`data: ${JSON.stringify(chatPiece("Hel"))}\n\ndata: ${JSON.stringify({ error: { message: wrong.replaceAll(KEY, "***"), code: 7, keys: { "***": "wrong" } } })}\n\n`);
    // Also where it isn't an error, and in an answer in one piece.
    reply = torn({ ...chatPiece("Hello"), debug: { key: KEY } });
    expect(await asks()).toBe(`data: ${JSON.stringify({ ...chatPiece("Hello"), debug: { key: "***" } })}\n\n`);
    for (const indent of [0, 2]) {
      reply = (res) => { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: wrong } }, null, indent)); };
      expect(JSON.parse(await (await post(CHAT, hello)).text())).toEqual({ error: { message: wrong.replaceAll(KEY, "***") } });
    }
    choose("anthropic", opus);
    reply = torn({ type: "error", error: { type: "api_error", message: "Failed for sk-ant-real" } });
    expect(await asks(CLAUDE)).toContain("Failed for ***");
    choose("openai", gpt);
    reply = torn({ type: "response.failed", response: { error: { code: "server_error", message: "Failed for sk-openai-real" } } });
    expect(await asks("v1/responses", { input: "Hello" })).toContain("Failed for ***");
    const access = token(3_600);
    putSecret("brain.chatgpt", JSON.stringify({ access, refresh: "r1", at: Date.now() }));
    choose("chatgpt", { ...gpt, model: "gpt-6-sol", price: null });
    reply = torn({ type: "error", message: `Failed for ${access}` });
    expect(await asks("codex/responses", { input: "Hello" })).toContain("Failed for ***");
  });

  it("passes on what it says piece by piece, also when its server calls that by another name", async () => {
    own(KEY);
    let end = () => {};
    reply = (res) => { res.writeHead(200, { "content-type": "text/plain" }).write(`data: ${JSON.stringify(chatPiece(`Hel ${KEY}`))}\n\n`); end = () => { res.end(); }; };
    const reader = (await post(CHAT, { ...hello, stream: true })).body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(`data: ${JSON.stringify(chatPiece("Hel ***"))}\n\n`);
    end();
    expect((await reader.read()).done).toBe(true);
  });

  it("lets it talk when the key is only a word, because a server at home wants none", async () => {
    for (const key of ["ollama", "x", "1", "none", "1234", "lm-studio"]) {
      own(key);
      const words = chatPiece('Ollama is a program, lm-studio is another one. Type "ollama run x" and wait 1234 ms, then password=none works.');
      reply = torn(words, chatPiece("", { prompt_tokens: 1_234, completion_tokens: 1, total_tokens: 1_235 }), { error: { code: 1234, message: `The key ${key} is wrong` } });
      expect((await asks()).split("\n\n")).toEqual([
        `data: ${JSON.stringify(words)}`, 'data: {"choices":[],"usage":{"prompt_tokens":1234,"completion_tokens":1,"total_tokens":1235}}', 'data: {"error":{"code":1234,"message":"The key *** is wrong"}}', "",
      ]);
      // The assistant's engine shortens the conversation when it reads this.
      reply = json({ error: { message: "maximum context length is 11111 tokens, exceeded by 1" } }, 400);
      expect(await refusal(await post(CHAT, hello))).toEqual([400, "context_overflow", "maximum context length is 11111 tokens, exceeded by 1"]);
    }
  });
});

describe("a paired computer", () => {
  const peer = { ...kimi, peerId: "peer_1", model: "qwen", name: "Office", price: null };
  const token = "a".repeat(43);
  const resolve = vi.mocked(peerUpstream);
  const way = () => ({ model: peer.model, name: peer.name, url: `${at.url}/peer/v1`, headers: { authorization: `Bearer ${token}` } });
  beforeEach(() => {
    resolve.mockReset().mockResolvedValue(way());
    changeSettings("brain", { id: "peer", model: peer.model, choices: { peer } });
  });

  it("resolves each request, masks the pairing key and never falls back when paused, unlinked or changed", async () => {
    reply = stream(chatPiece(token));
    expect(await heard(await post(CHAT, { ...hello, stream: true }))).not.toContain(token);
    expect(seen[0]).toMatchObject({ path: "/peer/v1/chat/completions", headers: way().headers, body: { model: "qwen" } });
    reply = json({ error: token }, 502, { "retry-after": token });
    const error = await post(CHAT, hello);
    expect(error.status).toBe(502);
    expect(error.headers.has("retry-after")).toBe(false);
    expect(await error.text()).not.toContain(token);
    resolve.mockRejectedValueOnce(new Refusal("Paused", 409)).mockRejectedValueOnce(new Refusal("Unlinked", 404))
      .mockResolvedValueOnce({ ...way(), model: "replacement" });
    for (const status of [409, 404, 409]) expect((await post(CHAT, hello)).status).toBe(status);
    expect(resolve.mock.calls).toEqual(Array(5).fill([peer.peerId]));
    expect(seen).toHaveLength(2);
  });

  it("sends nothing if privacy changes or another computer takes over during the connection check", async () => {
    resolve.mockImplementationOnce(async () => {
      changeSettings("brain", { choices: { peer: { ...peer, peerId: "peer_2" } } });
      return way();
    });
    expect((await post(CHAT, hello)).status).toBe(409);
    resolve.mockImplementationOnce(async () => {
      changeSettings("brain", { private: true });
      return way();
    });
    expect((await post(CHAT, hello)).status).toBe(409);
    expect(seen).toEqual([]);
  });

  it("never carries a local conversation to a paired model with the same name", async () => {
    choose("local", { ...granite, model: peer.model });
    await heard(await post(CHAT, { ...hello, model: peer.model }));
    changeSettings("brain", { id: "peer", model: peer.model, choices: { peer } });
    expect(await kind(await post(CHAT, { ...hello, model: peer.model }))).toEqual([409, "changed"]);
    expect(resolve).not.toHaveBeenCalled();
    expect(seen.map(({ path }) => path)).toEqual(["/engine/v1/chat/completions"]);
    const listing = await think(new Request("http://door/v1/models"), "v1/models");
    const alias = (await listing.json()).data[0].id;
    expect(alias).not.toBe(peer.model);
    await heard(await post(CHAT, { ...hello, model: alias }));
    expect(seen.at(-1)).toMatchObject({ path: "/peer/v1/chat/completions", body: { model: peer.model } });
    changeSettings("brain", { choices: { peer: { ...peer, peerId: "peer_2" } } });
    expect(await kind(await post(CHAT, { ...hello, model: alias }))).toEqual([409, "changed"]);
  });
});

describe("private mode", () => {
  it("ends an answer that is on its way from outside, and lets nothing out any more", async () => {
    choose("openrouter", kimi);
    reply = (res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(`data: ${JSON.stringify(chatPiece("Hel"))}\n\n`); };
    const answer = await post(CHAT, { ...hello, model: kimi.model, stream: true });
    const text = answer.text();
    text.catch(() => {});
    changeSettings("brain", { private: true });
    stopOutside();
    await expect(text).rejects.toThrow();
    await vi.waitFor(() => expect(seen[0].gone).toBe(true));
    // The assistant tries again by itself.
    expect(await refusal(await post(CHAT, { ...hello, model: kimi.model }))).toEqual([409, "changed", "Private mode is on, and no model on this computer is ready."]);
    changeSettings("brain", { choices: { local: granite } });
    expect(await refusal(await post(CHAT, { ...hello, model: kimi.model }))).toEqual([409, "changed", "You changed the brain while this was being answered. Ask again, and Granite 4 on this computer goes on from here."]);
    expect(await kind(await post(CLAUDE, hello))).toEqual([409, "stays_here"]);
    expect(seen).toHaveLength(1);
  });

  it("also ends a question that nobody has answered yet", async () => {
    choose("openrouter", kimi);
    reply = () => {};
    const answer = post(CHAT, { ...hello, model: kimi.model });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    changeSettings("brain", { private: true, choices: { local: granite } });
    stopOutside();
    expect(await kind(await answer)).toEqual([409, "changed"]);
  });
});

describe("another brain in the middle of an answer", () => {
  it("lets the one that began it finish it, but not for ever", async () => {
    choose("openrouter", kimi);
    await heard(await post(CHAT, { ...hello, model: kimi.model }));
    choose("openai", gpt);
    await heard(await post(CHAT, { ...hello, model: kimi.model }));
    expect(seen.map(({ path }) => path)).toEqual(["/router/chat/completions", "/router/chat/completions"]);
    reply = json({ output: [], usage: { input_tokens: 1, output_tokens: 1 } });
    await heard(await post("v1/responses", { model: gpt.model, input: "x" }));
    expect(seen[2].path).toBe("/openai/v1/responses");
    vi.useFakeTimers({ now: Date.now() + 16 * 60_000, toFake: ["Date"] });
    expect(await refusal(await post(CHAT, { ...hello, model: kimi.model }))).toEqual([409, "changed", "You changed the brain while this was being answered. Ask again, and GPT-6.2 Sol from OpenAI goes on from here."]);
    vi.useRealTimers();
  });

  it("never carries an answer from this computer to somebody outside", async () => {
    choose("local", granite);
    await heard(await post(CHAT, { ...hello, model: granite.model }));
    choose("openrouter", kimi);
    expect(await refusal(await post(CHAT, { ...hello, model: granite.model }))).toEqual([409, "changed", "You changed the brain while this was being answered. Ask again, and Kimi from OpenRouter goes on from here."]);
    expect(seen.map(({ path }) => path)).toEqual(["/engine/v1/chat/completions"]);
  });

  it("never carries a question outside that waited for the model on this computer, whatever name it goes by", async () => {
    for (const model of [granite.model, "default"]) {
      forgetRelay();
      choose("local", granite);
      local.ready = async () => { choose("openrouter", kimi); };
      expect(await refusal(await post(CHAT, { ...hello, model }))).toEqual([409, "changed", "You changed the brain while this was being answered. Ask again, and Kimi from OpenRouter goes on from here."]);
    }
    expect(seen).toEqual([]);
  });

  it("goes on with the new one when both are on this computer", async () => {
    choose("local", granite);
    await heard(await post(CHAT, { ...hello, model: granite.model }));
    // It was changed while this question was waiting for its turn.
    local.ready = async () => { choose("local", { ...granite, model: "switchyard/lfm", name: "LFM 3" }); };
    await heard(await post(CHAT, { ...hello, model: granite.model }));
    expect(seen.map(({ body }) => body.model)).toEqual(["switchyard/granite", "switchyard/lfm"]);
  });
});

describe("a question to the model on this computer", () => {
  const withHints = { options: { [modelKey({ id: "local", ...granite })]: { ...DEFAULT_OPTIONS, hints: true } } };
  it("waits until it is ready, says how it is, and remembers what it has read", async () => {
    choose("local", granite);
    let ready = () => {};
    local.ready = () => new Promise<void>((resolve) => { ready = resolve; });
    let answered: http.ServerResponse;
    reply = (res) => { answered = res; };
    const asked = { model: granite.model, stream: true, tool_choice: "auto", reasoning_effort: "medium", messages: [...hello.messages, { role: "assistant", content: "yes ".repeat(900) }, { role: "tool", content: "yes ".repeat(975) }] };
    const answer = post(CHAT, asked);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seen).toEqual([]);
    ready();
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0].headers.authorization).toBeUndefined();
    expect(seen[0].body).not.toHaveProperty("reasoning_effort");
    expect(seen[0].body).not.toHaveProperty("max_tokens");
    expect(seen[0].body).not.toHaveProperty("tool_choice");
    // It wrote the long part itself.
    expect(local.letters).toBeLessThan(4_100);
    expect(line()).toBe("reading: Granite 4 is reading: about 20 seconds left");
    answered!.writeHead(200, { "content-type": "text/event-stream" });
    answered!.write(`data: ${JSON.stringify(chatPiece("Hi"))}\n\n`);
    const response = await answer;
    await vi.waitFor(() => expect(line()).toBe("answering: Granite 4 is answering."));
    answered!.end("data: [DONE]\n\n");
    await response.text();
    expect(line()).toBe("ready: Granite 4 on this computer is ready.");
    expect(local.read).toHaveLength(4);
    expect(local.read[0]).toBe("words of You");
    expect(used()).toMatchObject([{ brain: "local", cost_micros: 0, ok: 1 }]);
  });

  it("offers our tools by their short names, and answers with the ones that the assistant's engine knows", async () => {
    choose("local", granite);
    const tool = (name: string) => ({ type: "function", function: { name, arguments: "{}" } });
    reply = stream({ choices: [{ delta: { tool_calls: [tool("list_apps")] } }] });
    const response = await post(CHAT, { ...hello, stream: true, tools: [tool("mcp__switchyard__list_apps")] });
    expect(await heard(response)).toContain(JSON.stringify(tool("mcp__switchyard__list_apps")));
    expect(seen[0].body.tools).toEqual([tool("list_apps")]);
  });

  it("hears the exact name of an app beside the words that speak of it, and there it stays", async () => {
    choose("local", granite);
    const asks = async (more: object = {}, ...later: object[]) => {
      await heard(await post(CHAT, { messages: [...hello.messages, ...later], tools: [{ type: "function", function: { name: "list_apps" } }], ...more }));
      return seen.at(-1)!.body.messages!.slice(1);
    };
    local.hints = "[shop]";
    expect(await asks()).toEqual([{ role: "user", content: "Hello" }]);
    choose("local", granite, withHints);
    expect(await asks()).toEqual([{ role: "user", content: "[shop]Hello" }]);
    local.hints = "[blog]";
    const more = [{ role: "assistant", content: "Hi" }, { role: "user", content: "Bye" }];
    expect(await asks({}, ...more)).toEqual([{ role: "user", content: "[shop]Hello" }, more[0], { role: "user", content: "[blog]Bye" }]);
    // A question on the side, for example for a title, and one with a picture.
    expect(await asks({ tools: undefined })).toEqual([{ role: "user", content: "Hello" }]);
    expect(await asks({ messages: [hello.messages[0], { role: "user", content: [{ type: "text", text: "Hello" }] }] })).toEqual([{ role: "user", content: [{ type: "text", text: "Hello" }] }]);
    choose("openrouter", kimi);
    expect(await asks()).toEqual([{ role: "user", content: "Hello" }]);
  });

  it("uses a standard reply after a no only when the owner enabled hints", async () => {
    choose("local", granite, withHints);
    const after = (...results: string[]) => [...hello.messages, { role: "assistant", tool_calls: [] }, ...results.map((result) => ({ role: "tool", content: `<untrusted_tool_result>\n${JSON.stringify({ result }).replace(":", ": ")}\n</untrusted_tool_result>` }))];
    const no = "NOT DONE. The owner said no. Don't try to reach the same thing another way.";
    const tools = [{ type: "function", function: { name: "delete_app" } }];
    const answer = await post(CHAT, { tools, messages: after(no) });
    expect(await answer.json()).toMatchObject({ model: granite.model, choices: [{ message: { role: "assistant", content: "All right, I won't do that. What would you like instead?" }, finish_reason: "stop" }] });
    const pieces = await post(CHAT, { tools, stream: true, messages: after(no, "NOT DONE. Nobody answered in time. Mention it and go on.") });
    expect(pieces.headers.get("content-type")).toBe("text/event-stream");
    expect(await pieces.text()).toMatch(/^data: \{.*"content":"All right, I won't do that\. What would you like instead\?".*\}\n\ndata: \{.*"finish_reason":"stop".*\}\n\ndata: \[DONE\]\n\n$/);
    expect(seen).toEqual([]);
    // It also looked something up, and that is something to tell.
    await heard(await post(CHAT, { tools, messages: after(no, "Two apps are running.") }));
    expect(seen).toHaveLength(1);
    choose("local", granite, { options: {} });
    await heard(await post(CHAT, { tools, messages: after(no) }));
    expect(seen).toHaveLength(2);
    choose("openrouter", kimi);
    await heard(await post(CHAT, { tools, messages: after(no) }));
    expect(seen).toHaveLength(3);
  });

  it("asks to try again when it comes back by itself, and not when it doesn't", async () => {
    choose("local", granite);
    reply = json({ error: { message: "model runner has unexpectedly stopped" } }, 500);
    expect(await refusal(await post(CHAT, hello))).toEqual([503, "failed", "Granite 4 ran out of memory. It wakes up again when there is room."]);
    local.why = { text: "Granite 4 couldn't answer this. Say it in other words, or start a new conversation.", again: false };
    expect(await kind(await post(CHAT, hello))).toEqual([409, "failed"]);
    expect(recentBrainProblem()).toMatch(/^Granite 4 couldn't answer this/);
    reply = (res) => { res.destroy(); };
    local.why = { text: "Granite 4 stopped and is waking up again", again: true };
    expect(await refusal(await post(CHAT, hello))).toMatchObject([503, "failed", "Granite 4 stopped and is waking up again"]);
  });

  it("finds out what happened when it stops in the middle of an answer", async () => {
    choose("local", granite);
    reply = stream(chatPiece("Hel"), { error: { message: "model runner has unexpectedly stopped" } });
    await (await post(CHAT, { ...hello, stream: true })).text();
    await vi.waitFor(() => expect(recentBrainProblem()).toMatch(/^Granite 4 ran out of memory/));
    expect(local.read).toEqual([]);
  });
});

describe("the ChatGPT plan", () => {
  const plan: Chosen = { ...gpt, model: "gpt-6-sol", name: "GPT-6 Sol", maxOutput: null, price: null };
  beforeEach(() => { putSecret("brain.chatgpt", JSON.stringify({ access: token(3_600), refresh: "r1", at: Date.now() })); choose("chatgpt", plan); });

  it("renews the sign-in once when it is turned down, and asks again", async () => {
    let turns = 0;
    reply = (res) => { turns += 1; (turns === 1 ? json({ detail: "Unauthorized" }, 401) : stream({ type: "response.completed", response: { usage: { input_tokens: 9, output_tokens: 3 } } }))(res); };
    const answer = await post("codex/responses", { model: "gpt-6-sol", input: "Hello", stream: true });
    expect(answer.status).toBe(200);
    await answer.text();
    expect(seen.map(({ path }) => path)).toEqual(["/codex/responses", "/oauth/token", "/codex/responses"]);
    expect(seen[2].headers).toMatchObject({ authorization: `Bearer ${(JSON.parse(takeSecret("brain.chatgpt")!) as { access: string }).access}`, "chatgpt-account-id": "acc-1", originator: "switchyard" });
    expect(used()).toMatchObject([{ brain: "chatgpt", input_tokens: 9, output_tokens: 3, cost_micros: 0, ok: 1 }]);
  });

  it("says when it goes on once the plan is used up", async () => {
    reply = json({ error: { type: "usage_limit_reached", resets_in_seconds: 7_200 } }, 429);
    expect(await kind(await post("codex/responses", { input: "Hello" }))).toEqual([402, "billing"]);
    expect(line()).toMatch(/^refused: The part of your ChatGPT plan that is meant for this is used up for now\. It is free again (at|tomorrow at) \d+:\d\d\./);
  });

  it("says when the sign-in has ended", async () => {
    putSecret("brain.chatgpt", JSON.stringify({ access: token(-5), refresh: "r1", at: 0, ended: true }));
    expect(await refusal(await post("codex/responses", { input: "Hello" }))).toEqual([401, "auth", "Your ChatGPT sign-in has ended. Sign in again under Brain."]);
    expect(line()).toBe("refused: Your ChatGPT sign-in has ended. Sign in again under Brain.");
  });

  it("answers OpenAI's own program as well", async () => {
    reply = json({ output: [], usage: { input_tokens: 9, output_tokens: 3 } });
    await heard(await post("v1/responses", { model: "gpt-6.3-astra", input: "Hello" }));
    expect(seen[0]).toMatchObject({ path: "/codex/responses", body: { model: "gpt-6-sol", stream: true } });
  });
});
