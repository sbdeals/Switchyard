import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const GB = 1024 ** 3;
const at = vi.hoisted(() => ({ url: "" }));
const machine = vi.hoisted(() => ({ total: 16 * 1024 ** 3, free: 9 * 1024 ** 3 as number | null, disk: 100 * 1024 ** 3, inside: false, processors: 4, card: null }));
const engine = vi.hoisted(() => ({
  there: true, kind: "own", found: [] as { id: string; name: string; bytes: number; vision: boolean; whyNot?: string }[], log: [] as string[],
  get: null as null | ((hooks: { signal: AbortSignal; progress(bytes: number, checking: boolean): void; note(text: string): void }) => Promise<void>), dropped: 0,
}));
const tried = vi.hoisted(() => ({ fails: null as null | (() => Promise<void>), log: [] as string[] }));
const settled = vi.hoisted(() => ({ times: 0 }));
const signedIn = vi.hoisted(() => ({ onIn: null as null | (() => Promise<void>), models: [] as unknown[], out: 0 }));
vi.mock("server-only", () => ({}));
vi.mock("../core/owner", () => ({ ownerOrRefusal: async () => ({ name: "Ada" }) }));
vi.mock("@/agent/lib/peers", () => ({ peerUpstream: vi.fn() }));
vi.mock("./machine", () => ({ lookAtMachine: async () => machine, describeMachine: () => "This computer." }));
vi.mock("./box", () => ({ engineUse: async () => 0, dropPieces: async () => { engine.dropped += 1; }, withKeeper: async (work: (at: string) => Promise<unknown>) => work("") }));
vi.mock("./first-words", () => ({ switchyardTools: async () => [{ type: "function", function: { name: "mcp__switchyard__list_apps", description: "", parameters: {} } }] }));
vi.mock("../assistant/change", () => ({ settle: async () => { settled.times += 1; } }));
vi.mock("./engines", async () => {
  const { MODELS } = await import("./catalog");
  const one = {
    get kind() { return engine.kind; }, name: "Ollama", found: async () => engine.found,
    async get(model: { id: string; name: string; bytes: number }, hooks: Parameters<NonNullable<typeof engine.get>>[0]) {
      engine.log.push(`get ${model.id}`);
      await engine.get?.(hooks);
      engine.found.push({ id: model.id, name: model.name, bytes: model.bytes, vision: false });
    },
    take: async (id: string) => `switchyard/${id}`, remove: async (id: string) => { engine.log.push(`remove ${id}`); engine.found = engine.found.filter((one) => one.id !== id); },
  };
  return {
    findEngine: async () => (engine.there ? one : null), modelOf: (id: string) => MODELS.find((model) => model.id === id),
  };
});
vi.mock("./local", () => ({
  follow: async () => { tried.log.push("follow"); }, wakeAgain: async () => {}, forgetWords: () => { tried.log.push("forget"); },
  tryOut: async (chosen: { model: string }, { step }: { step(share: number, note: string): void }, take: (tried: object) => void) => {
    tried.log.push(`try ${chosen.model}`);
    step(0.5, "It reads its instructions");
    await tried.fails?.();
    take({ ...chosen, reads: 40, writes: 10 });
  },
}));
vi.mock("./plan", async (original) => ({
  ...await original<typeof import("./plan")>(),
  startSignIn: async (onIn: () => Promise<void>) => { signedIn.onIn = onIn; return { state: "waiting", code: "ABCD-12345" }; }, signOut: () => { signedIn.out += 1; }, cancelSignIn: () => { signedIn.out += 1; },
  planModels: async () => signedIn.models, planWay: async () => ({ url: `${at.url}/codex`, headers: { authorization: "Bearer plan" }, papers: "plan" }),
}));
vi.mock("./address", async (original) => {
  const real = await original<typeof import("./address")>();
  return { ...real, ownAddress: (typed: string) => (typed.startsWith("home") ? `${at.url}/${typed}/v1` : real.ownAddress(typed)) };
});
import { GET, PATCH } from "@/app/api/agent/brain/route";
import { peerUpstream } from "@/agent/lib/peers";
import { listActivity } from "../core/activity";
import { all } from "../core/db";
import { jobEnd, stopJob } from "../core/jobs";
import { Refusal } from "../core/route";
import { changeSettings, DEFAULT_SETTINGS, getSettings } from "../core/settings";
import { putSecret, takeSecret } from "../core/vault";
import { activePeerId, chosenBrain } from "./brain";
import { enterAddress, enterKey, forgetWay, forgetWishes, removeLocal, setLimit, setPrivate, signInToPlan, chooseLocal, chooseOutside } from "./choose";
import { COMPANIES } from "./clouds";
import { forgetOffers } from "./offered";
import { brainState, forgetState, question, recentBrainProblem } from "./state";
import type { Chosen } from "./types";

type Handler = (path: string, headers: http.IncomingHttpHeaders, body: Record<string, unknown>) => { status?: number; json?: unknown; stream?: unknown[] } | undefined;
let answers: Handler = () => undefined;
const asked: { path: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }[] = [];
const server = http.createServer(async (req, res) => {
  let text = "";
  for await (const piece of req) text += piece;
  const body = text ? JSON.parse(text) as Record<string, unknown> : {};
  asked.push({ path: req.url!, headers: req.headers, body });
  const { status = 200, json, stream } = answers(req.url!, req.headers, body) ?? { status: 404, json: {} };
  res.writeHead(status, { "content-type": stream ? "text/event-stream" : "application/json" });
  res.end(stream ? stream.map((piece) => `data: ${JSON.stringify(piece)}\n\n`).join("") : JSON.stringify(json));
});
const OWNER = { kind: "owner", name: "Ada" } as const;
const GRANITE = "granite4:tiny-h";
const KEY = "sk-ant-api03-0123456789abcdef";
const written = () => listActivity().map(({ title }) => title);
const now = () => { const { id, model } = getSettings("brain"); return [id, model]; };
const refused = async (work: Promise<unknown>) => { const error = await work.then(() => null, (one: unknown) => one); expect(error).toBeInstanceOf(Refusal); return (error as Refusal).message; };
const claude: Handler = (path, headers) => {
  if (headers["x-api-key"] !== KEY) return { status: 401, json: { error: { type: "authentication_error", message: "invalid x-api-key" } } };
  if (path.startsWith("/anthropic/v1/models")) return { json: { data: ["claude-opus-5-6", "claude-sonnet-5-6"].map((id) => ({ id, display_name: id, max_input_tokens: 1_000_000, max_tokens: 128_000 })) } };
  return { stream: [{ type: "message_start", message: { usage: { input_tokens: 9, output_tokens: 1 } } }, { type: "message_delta", usage: { output_tokens: 3 } }] };
};
/** A brain of the owner's own that knows how to use tools. */
const home = (models: object[], more: Handler = () => undefined): Handler => (path, headers, body) => more(path, headers, body)
  ?? (path.endsWith("/models") ? { json: { data: models } } : path.endsWith("/chat/completions") ? { stream: [{ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "list_apps", arguments: "{}" } }] } }] }] } : undefined);
const local = (model: string, name: string): Chosen => ({ model: `switchyard/${model}`, from: model, name, contextLength: 65_536, maxOutput: 4_096, vision: false, price: null, engine: "own" });

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  at.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  COMPANIES.anthropic.base = `${at.url}/anthropic`;
  COMPANIES.openai.base = `${at.url}/openai/v1`;
});
afterAll(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => {
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "for-tests-only-0123456789abcdef");
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (const table of ["activity", "secrets", "model_usage"]) all(`DELETE FROM ${table}`);
  changeSettings("brain", { ...DEFAULT_SETTINGS.brain, choices: { local: undefined, anthropic: undefined, openai: undefined, custom: undefined, chatgpt: undefined } });
  forgetState();
  forgetOffers();
  forgetWishes();
  asked.length = 0;
  answers = () => undefined;
  Object.assign(machine, { free: 9 * GB });
  Object.assign(engine, { there: true, kind: "own", found: [], log: [], get: null, dropped: 0 });
  Object.assign(tried, { fails: null, log: [] });
  Object.assign(settled, { times: 0 });
  Object.assign(signedIn, { onIn: null, models: [], out: 0 });
});

describe("a model for this computer", () => {
  it("is got again when it was chosen, but isn't here anymore", async () => {
    changeSettings("brain", { id: "local", model: `switchyard/${GRANITE}`, choices: { local: local(GRANITE, "Granite 4") } });
    expect(await jobEnd((await chooseLocal(OWNER, GRANITE))!.id)).toMatchObject({ state: "done", note: "Granite 4 is ready" });
    expect(engine.log).toEqual([`get ${GRANITE}`]);
    expect(await chooseLocal(OWNER, GRANITE)).toBeNull();
  });

  it("is downloaded, tried out, and answers from then on", async () => {
    const seen: (number | null)[] = [];
    engine.get = async ({ progress }) => { progress(2.1e9, false); seen.push(getSettings("brain").pieces[GRANITE]); };
    const job = await chooseLocal(OWNER, GRANITE);
    expect(job).toMatchObject({ kind: "model", subject: GRANITE, title: "Granite 4", state: "running" });
    expect(await jobEnd(job!.id)).toMatchObject({ state: "done", note: "Granite 4 is ready" });
    // If Switchyard ends in the middle of it, a part is there, and nobody knows how much.
    expect(seen).toEqual([0]);
    expect(engine.log).toEqual([`get ${GRANITE}`]);
    expect(now()).toEqual(["local", `switchyard/${GRANITE}`]);
    expect(chosenBrain()).toMatchObject({ label: "Granite 4 on this computer", maxOutput: null });
    expect(getSettings("brain")).toMatchObject({ pieces: {}, choices: { local: { from: GRANITE, engine: "own", reads: 40 } } });
    expect(written()).toEqual(["Chose Granite 4 on this computer", "Got Granite 4 for this computer"]);
    expect(settled.times).toBe(1);
  });

  it("goes on where it was stopped", async () => {
    engine.get = async ({ progress, signal }) => { progress(1.9e9, false); await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))); };
    const job = await chooseLocal(OWNER, GRANITE);
    await vi.waitFor(() => expect(engine.log).toHaveLength(1));
    stopJob(job!.id);
    expect(await jobEnd(job!.id)).toMatchObject({ state: "stopped" });
    expect(getSettings("brain").pieces).toEqual({ [GRANITE]: 1.9e9 });
    expect(now()).toEqual([null, null]);
    expect(written()).toEqual([]);
    // Stopped again before anything was said: what is known stays known.
    engine.get = async () => { throw new Refusal("The download broke off."); };
    expect(await jobEnd((await chooseLocal(OWNER, GRANITE))!.id)).toMatchObject({ state: "failed", error: "The download broke off." });
    expect(getSettings("brain").pieces).toEqual({ [GRANITE]: 1.9e9 });
    // The disk was full, so the engine threw the pieces away.
    engine.get = async ({ progress }) => { progress(3e9, false); progress(0, false); throw new Refusal("Your disk is nearly full."); };
    await jobEnd((await chooseLocal(OWNER, GRANITE))!.id);
    expect(getSettings("brain").pieces).toEqual({});
  });

  it("isn't even begun when it doesn't fit", async () => {
    machine.free = 3 * GB;
    expect(await refused(chooseLocal(OWNER, GRANITE))).toBe("Needs 4.5 GB of free memory. Right now 3 GB are free.");
    expect(engine.log).toEqual([]);
    engine.there = false;
    expect(await refused(chooseLocal(OWNER, GRANITE))).toBe("There is no program on this computer yet that can run a model. Get that first.");
  });

  it("doesn't push out a brain that was chosen while it was on its way", async () => {
    changeSettings("brain", { id: "local", model: "switchyard/lfm3:1.7b", choices: { local: local("lfm3:1.7b", "LFM 3") } });
    engine.found = [{ id: "lfm3:1.7b", name: "LFM 3", bytes: 1e9, vision: false }];
    let arrived = () => {};
    engine.get = () => new Promise<void>((resolve) => { arrived = resolve; });
    const job = await chooseLocal(OWNER, GRANITE);
    await vi.waitFor(() => expect(engine.log).toHaveLength(1));
    // It was there and works, so there is nothing to wait for.
    expect(await chooseLocal(OWNER, "lfm3:1.7b")).toBeNull();
    arrived();
    expect(await jobEnd(job!.id)).toMatchObject({ state: "done", note: "Granite 4 is here" });
    expect(tried.log).not.toContain(`try switchyard/${GRANITE}`);
    expect(now()).toEqual(["local", "switchyard/lfm3:1.7b"]);
  });

  it("answers in private mode as soon as it is there, whatever was chosen before", async () => {
    putSecret("brain.anthropic", KEY);
    answers = claude;
    let arrived = () => {};
    engine.get = () => new Promise<void>((resolve) => { arrived = resolve; });
    const job = await chooseLocal(OWNER, GRANITE);
    await chooseOutside(OWNER, "anthropic", null);
    await setPrivate(OWNER, true);
    expect(chosenBrain()).toBeNull();
    arrived();
    await jobEnd(job!.id);
    expect(chosenBrain()?.label).toBe("Granite 4 on this computer");
    await setPrivate(OWNER, false);
    expect(chosenBrain()?.label).toBe("Claude Opus 5.6 from Anthropic");
  });

  it("leaves everything as it was when it can't do the job", async () => {
    changeSettings("brain", { id: "openai", model: "gpt-6.2-sol" });
    tried.fails = async () => { throw new Refusal("Granite 4 was tried with one of Switchyard's tools and couldn't use it. Choose another model."); };
    const job = await chooseLocal(OWNER, GRANITE);
    expect(await jobEnd(job!.id)).toMatchObject({ state: "failed", error: expect.stringMatching(/couldn't use it/) as string });
    expect(now()).toEqual(["openai", "gpt-6.2-sol"]);
    expect(getSettings("brain").choices.local).toBeUndefined();
  });

  it("can be one that the owner's own program has", async () => {
    engine.kind = "ollama";
    engine.found = [{ id: "mine:8b", name: "mine:8b", bytes: 5e9, vision: true }, { id: "big:cloud", name: "big:cloud", bytes: 1, vision: false, whyNot: "It isn't on this computer: Ollama passes the questions on to its own servers." }];
    await jobEnd((await chooseLocal(OWNER, "mine:8b"))!.id);
    expect(chosenBrain()).toMatchObject({ name: "mine:8b", vision: true, engine: "ollama", local: true });
    expect(await refused(chooseLocal(OWNER, "big:cloud"))).toMatch(/^It isn't on this computer/);
    expect(await refused(chooseLocal(OWNER, "nobody:knows"))).toBe("This model isn't here.");
  });

  it("can be removed, also the one that answers", async () => {
    engine.found = ["lfm3:1.7b", GRANITE].map((id) => ({ id, name: id, bytes: 1e9, vision: false }));
    changeSettings("brain", { id: "local", model: `switchyard/${GRANITE}`, choices: { local: local(GRANITE, "Granite 4") } });
    await removeLocal(OWNER, "lfm3:1.7b", "own", "delete");
    expect(chosenBrain()).toMatchObject({ name: "Granite 4" });
    await removeLocal(OWNER, GRANITE, "own", "delete");
    expect(engine.log).toEqual(["remove lfm3:1.7b", `remove ${GRANITE}`]);
    expect(now()).toEqual([null, null]);
    expect(getSettings("brain").choices.local).toBeUndefined();
    expect(settled.times).toBe(1);
    expect(written()).toEqual(["Removed Granite 4 from this computer", "Removed LFM 3 from this computer"]);
    changeSettings("brain", { pieces: { [GRANITE]: 5 } });
    await removeLocal(OWNER, GRANITE, "own", "discard");
    expect(engine.dropped).toBe(1);
    expect(getSettings("brain").pieces).toEqual({});
  });
});

describe("a key", () => {
  it("is tried before it is used, and never written down where others read", async () => {
    answers = claude;
    await enterKey(OWNER, "anthropic", ` ${KEY}\n`);
    expect(asked.map(({ path }) => path)).toEqual(["/anthropic/v1/models?limit=1000", "/anthropic/v1/messages"]);
    expect(asked[1].body).toMatchObject({ model: "claude-opus-5-6", max_tokens: 16 });
    expect(takeSecret("brain.anthropic")).toBe(KEY);
    expect(chosenBrain()).toMatchObject({ label: "Claude Opus 5.6 from Anthropic", price: { input: 4 } });
    expect(JSON.stringify(listActivity())).not.toContain(KEY.slice(-8));
    expect(written()).toEqual(["Chose Claude Opus 5.6 from Anthropic", "Entered a key for Anthropic"]);
    expect(all("SELECT input_tokens, output_tokens FROM model_usage").map((row) => ({ ...row as object }))).toEqual([{ input_tokens: 9, output_tokens: 3 }]);
    expect(settled.times).toBe(1);
  });

  it("changes nothing when it is wrong", async () => {
    putSecret("brain.anthropic", "sk-ant-api03-the-old-one");
    changeSettings("brain", { id: "openai", model: "gpt-6.2-sol" });
    answers = claude;
    expect(await refused(enterKey(OWNER, "anthropic", "sk-ant-api03-wrong-wrong"))).toBe("Anthropic didn't accept this key.");
    expect(takeSecret("brain.anthropic")).toBe("sk-ant-api03-the-old-one");
    expect(now()).toEqual(["openai", "gpt-6.2-sol"]);
    expect(await refused(enterKey(OWNER, "openai", KEY))).toBe("This looks like a key for Anthropic, not for OpenAI.");
    expect(await refused(enterKey(OWNER, "anthropic", "sk-ant-oat01-0123456789abcdef"))).toMatch(/belongs to a Claude plan/);
    expect(await refused(enterKey(OWNER, "anthropic", "  "))).toBe("Paste the key first.");
    expect(await refused(enterKey(OWNER, "anthropic", "two words of text"))).toBe("This isn't a whole key. Copy it again, all of it.");
    expect(asked).toHaveLength(1);
  });

  it("is kept when only the money is missing, but doesn't answer yet", async () => {
    changeSettings("brain", { id: "openai", model: "gpt-6.2-sol" });
    answers = (path, headers, body) => (path.endsWith("/messages") ? { status: 400, json: { error: { message: "Your credit balance is too low to access the Anthropic API." } } } : claude(path, headers, body));
    expect(await refused(enterKey(OWNER, "anthropic", KEY))).toBe("There is no money left on your account at Anthropic. Add some there, and it goes on. Your key is kept, so after that you only have to choose a model.");
    expect(takeSecret("brain.anthropic")).toBe(KEY);
    expect(now()).toEqual(["openai", "gpt-6.2-sol"]);
    answers = claude;
    await chooseOutside(OWNER, "anthropic", "claude-sonnet-5-6");
    expect(chosenBrain()?.label).toBe("Claude Sonnet 5.6 from Anthropic");
  });

  it("says at once that the one that answers can't any more, when its new key has no money", async () => {
    answers = claude;
    await enterKey(OWNER, "anthropic", KEY);
    expect(brainState().stage).toBe("ready");
    answers = (path, headers, body) => (path.endsWith("/messages") ? { status: 400, json: { error: { message: "Your credit balance is too low to access the Anthropic API." } } } : claude(path, headers, body));
    await refused(enterKey(OWNER, "anthropic", KEY));
    expect(brainState()).toMatchObject({ stage: "refused", text: "There is no money left on your account at Anthropic. Add some there, and it goes on." });
  });

  it("can ask the models its company has, and no others", async () => {
    answers = claude;
    expect(await refused(chooseOutside(OWNER, "anthropic", null))).toBe("There is no key for Anthropic yet. Enter one first.");
    await enterKey(OWNER, "anthropic", KEY);
    expect(await refused(chooseOutside(OWNER, "anthropic", "claude-of-tomorrow"))).toBe("Anthropic doesn't offer this model to you (anymore). Choose another one.");
    // Going back to it later needs no new choice.
    await chooseOutside(OWNER, "anthropic", "claude-sonnet-5-6");
    changeSettings("brain", { id: "openai", model: "gpt-6.2-sol" });
    await chooseOutside(OWNER, "anthropic", null);
    expect(now()).toEqual(["anthropic", "claude-sonnet-5-6"]);
  });

  it("can be forgotten, and then nobody answers with it", async () => {
    answers = claude;
    await enterKey(OWNER, "anthropic", KEY);
    await forgetWay(OWNER, "anthropic");
    expect(takeSecret("brain.anthropic")).toBeNull();
    expect(chosenBrain()).toBeNull();
    expect(written()[0]).toBe("Took the key for Anthropic away");
  });
});

describe("a paired computer", () => {
  const id = "peer_mc3k1x9f_4f2a9c7340";
  const pick = { peer: { id, model: "qwen", consent: true } };
  const path = "http://localhost/api/agent/brain";
  const patch = (body: object) => PATCH(new Request(path, { method: "PATCH", body: JSON.stringify(body) }));
  const resolve = vi.mocked(peerUpstream);
  beforeEach(() => {
    resolve.mockReset().mockImplementation(async () => ({
      model: "qwen", name: "Office", url: `${at.url}/peer/v1`, headers: { authorization: "Bearer peer-secret" },
    }));
    answers = home([{ id: "qwen" }]);
  });

  it("requires separate, explicit consent and respects private mode before asking anything", async () => {
    for (const body of [{ peer: { id } }, { peer: { id, consent: true, url: at.url } }, { use: { id: "peer" } }, { ...pick, private: false }]) {
      expect((await patch(body)).status).toBe(400);
    }
    await setPrivate(OWNER, true);
    expect((await patch(pick)).status).toBe(409);
    expect(resolve).not.toHaveBeenCalled();
    expect(asked).toEqual([]);
  });

  it("tries the shared model and a tool, keeps the saved servers and stores only the pairing reference", async () => {
    const saved = { local: local(GRANITE, "Granite 4"), custom: { model: "other", name: "Other", price: null, contextLength: 65536, maxOutput: null, vision: false } };
    const url = `${at.url}/home/v1`;
    changeSettings("brain", { id: "custom", model: "other", url, choices: saved });
    putSecret(`brain.custom:${url}`, "kept-key");
    expect((await patch(pick)).status).toBe(200);
    expect(asked.map(({ path }) => path)).toEqual(["/peer/v1/models", "/peer/v1/chat/completions"]);
    expect(asked.every(({ headers }) => headers.authorization === "Bearer peer-secret")).toBe(true);
    expect(asked[1].body).toMatchObject({ model: "qwen", stream: true, tools: [{ function: { name: "list_apps" } }] });
    expect(resolve.mock.calls).toEqual([[id], [id], [id]]);
    expect(activePeerId()).toBe(id);
    const info = await (await GET(new Request(path))).json();
    expect(info.active).toMatchObject({ id: "peer", peerId: id, model: "qwen", local: false, speaks: "chat" });
    expect(info.leaves).toContain("paired computer");
    expect(getSettings("brain")).toMatchObject({ url, choices: saved });
    expect(takeSecret(`brain.custom:${url}`)).toBe("kept-key");
    expect(JSON.stringify([info, getSettings("brain"), written()])).not.toMatch(/peer-secret|\/peer\/v1/);
    await setPrivate(OWNER, true);
    expect(chosenBrain()?.id).toBe("local");
    expect(activePeerId()).toBeUndefined();
  });

  it("pins only the selected peer, closes live cloud calls, and keeps the ordinary private switch local", async () => {
    changeSettings("voice", { provider: "openai" });
    expect((await patch({ selfHostedPeer: id })).status).toBe(409);
    expect((await patch(pick)).status).toBe(200);
    expect((await patch({ selfHostedPeer: id + "other" })).status).toBe(409);
    expect((await patch({ selfHostedPeer: id })).status).toBe(200);
    expect(getSettings("brain")).toMatchObject({ private: true, privatePeer: id });
    expect(getSettings("voice").provider).toBe("agent");
    expect(activePeerId()).toBe(id);
    expect((await patch({ use: { id: "openai" } })).status).toBe(409);
    expect((await patch({ private: true })).status).toBe(200);
    expect(activePeerId()).toBeUndefined();
    expect((await patch({ selfHostedPeer: id })).status).toBe(409);
    await setPrivate(OWNER, false);
    expect(getSettings("voice").provider).toBe("agent");
  });

  it("keeps the prior brain on a wrong model, a failed tool test, or a pause during the test", async () => {
    changeSettings("brain", { id: "local", model: `switchyard/${GRANITE}`, choices: { local: local(GRANITE, "Granite 4") } });
    const before = getSettings("brain");
    answers = home([{ id: "different" }]);
    expect((await patch(pick)).status).toBe(502);
    answers = home([{ id: "qwen" }], (path) => path.endsWith("completions") ? { stream: [] } : undefined);
    expect((await patch(pick)).status).toBe(400);
    answers = home([{ id: "qwen" }], (path) => {
      if (path.endsWith("completions")) resolve.mockRejectedValueOnce(new Refusal("Sharing paused.", 409));
      return undefined;
    });
    expect((await patch(pick)).status).toBe(409);
    expect(getSettings("brain")).toEqual(before);
  });
});

describe("an address of one's own", () => {
  it("retains a custom model's explicitly declared Responses support without changing its chat protocol", async () => {
    answers = home([{ id: "two", supported_endpoints: ["/v1/chat/completions", "/v1/responses"] }]);
    await enterAddress(OWNER, { url: "home" });
    expect(chosenBrain()).toMatchObject({ speaks: "chat", responsesPath: expect.stringMatching(/^v1\/custom\/[a-f0-9]{64}$/) });
    answers = home([{ id: "two", supported_endpoints: ["/v1/chat/completions", "/v1/responses-other"] }]);
    await enterAddress(OWNER, { url: "home" });
    expect(chosenBrain()).not.toHaveProperty("responsesPath");
  });

  it("offers what is there, and keeps the key for this address alone", async () => {
    answers = home([{ id: "big", max_model_len: 131_072 }, { id: "small", max_model_len: 8_192 }]);
    const { models } = (await enterAddress(OWNER, { url: "home", key: "secret-of-home" }))!;
    expect(models.map(({ id, why }) => [id, why])).toEqual([["big", undefined], ["small", "It is set up there for short conversations only: its context length is 8,192. The assistant needs 64,000 or more."]]);
    expect(getSettings("brain").url).toBeNull();
    expect(await enterAddress(OWNER, { url: "home", key: "secret-of-home", model: "big" })).toBeNull();
    expect(getSettings("brain")).toMatchObject({ id: "custom", model: "big", url: `${at.url}/home/v1`, choices: { custom: { contextLength: 131_072, price: null } } });
    expect(asked.at(-1)!.headers.authorization ?? asked.find(({ path }) => path.endsWith("completions"))!.headers.authorization).toBe("Bearer secret-of-home");
    expect(await refused(enterAddress(OWNER, { url: "home", key: "secret-of-home", model: "small" }))).toMatch(/context length is 8,192\./);
    // Another address never sees this key.
    asked.length = 0;
    answers = home([{ id: "other" }]);
    await enterAddress(OWNER, { url: "home2", key: "" });
    expect(asked.every(({ headers }) => headers.authorization === undefined)).toBe(true);
    expect(chosenBrain()).toMatchObject({ model: "other", contextLength: 65_536 });
    expect(takeSecret(`brain.custom:${at.url}/home/v1`)).toBeNull();
    // The same one needs it only once.
    await enterAddress(OWNER, { url: "home2", key: "secret-of-home2" });
    asked.length = 0;
    await enterAddress(OWNER, { url: "home2", key: "" });
    expect(asked[0].headers.authorization).toBe("Bearer secret-of-home2");
  });

  it("says what is wrong there", async () => {
    answers = home([{ id: "llama" }], (path) => (path === "/home/api/ps" ? { json: { models: [{ name: "llama:latest", context_length: 4_096 }] } } : undefined));
    expect(await refused(enterAddress(OWNER, { url: "home", key: "" }))).toBe("It is set up there for short conversations only: its context length is 4,096. The assistant needs 64,000 or more. Set OLLAMA_CONTEXT_LENGTH=65536 on that computer, start Ollama again, and try it once more.");
    answers = home([{ id: "llama" }], (path) => (path.endsWith("completions") ? { stream: [{ choices: [{ delta: { content: "I can't see your apps." } }] }] } : undefined));
    expect(await refused(enterAddress(OWNER, { url: "home", key: "" }))).toBe("llama was tried with one of Switchyard's tools and couldn't use it. Choose another model.");
    answers = () => ({ status: 401, json: {} });
    expect(await refused(enterAddress(OWNER, { url: "home", key: "" }))).toBe("It wants a key.");
    expect(await refused(enterAddress(OWNER, { url: "home", key: "wrong" }))).toBe("It didn't accept this key.");
    answers = () => ({ json: { hello: "world" } });
    expect(await refused(enterAddress(OWNER, { url: "home", key: "" }))).toBe("Something answers there, but it isn't a brain that Switchyard can talk to.");
    expect(await refused(enterAddress(OWNER, { url: "http://192.0.2.1:9999", key: "" }))).toMatch(/^Nothing answers at 192\.0\.2\.1:9999\./);
    expect(await refused(enterAddress(OWNER, { url: "http://169.254.169.254/", key: "" }))).toMatch(/^Enter an address like/);
    expect(getSettings("brain").url).toBeNull();
  }, 30_000);
});

describe("private mode", () => {
  it("ends what is on its way outside, and lets nobody outside be chosen", async () => {
    answers = claude;
    await enterKey(OWNER, "anthropic", KEY);
    let stopped = false;
    question({ name: "GPT-6.2 Sol", local: false }, () => { stopped = true; });
    asked.length = 0;
    await setPrivate(OWNER, true);
    expect(stopped).toBe(true);
    for (const work of [chooseOutside(OWNER, "anthropic", null), enterKey(OWNER, "anthropic", KEY), enterAddress(OWNER, { url: "home", key: "" }), signInToPlan(OWNER)]) {
      expect(await refused(work)).toBe("Private mode is on, so nobody outside of this computer is asked. Switch it off first.");
    }
    expect(asked).toEqual([]);
    expect(written()[0]).toBe("Switched private mode on");
  });
});

describe("the limit", () => {
  it("is an amount of money, or none", async () => {
    await setLimit(OWNER, 20);
    expect(getSettings("brain").monthlyLimit).toBe(20);
    expect(await refused(setLimit(OWNER, 0))).toMatch(/^Enter an amount in dollars, such as 20/);
    expect(await refused(setLimit(OWNER, "20"))).toMatch(/^Enter an amount/);
    await setLimit(OWNER, null);
    expect(getSettings("brain").monthlyLimit).toBeNull();
    expect(written()).toEqual(["Took the limit for paid brains away", "Set a limit of $20 a month for paid brains"]);
  });

  it("answers again right after it was raised", async () => {
    const { noteProblem } = await import("./state");
    changeSettings("brain", { id: "openai", model: "gpt-6.2-sol" });
    noteProblem("Your limit is used up.", Infinity);
    await setLimit(OWNER, 50);
    expect(recentBrainProblem()).toBeNull();
  });
});

describe("a ChatGPT plan", () => {
  it("answers once the owner has signed in", async () => {
    signedIn.models = [{ id: "gpt-6.2-sol", name: "GPT-6.2 Sol", line: "", contextLength: 272_000, maxOutput: null, vision: true, price: null, recommended: true }];
    answers = () => ({ stream: [{ type: "response.completed", response: { usage: { input_tokens: 9, output_tokens: 3 } } }] });
    expect(await signInToPlan(OWNER)).toMatchObject({ code: "ABCD-12345" });
    expect(chosenBrain()).toBeNull();
    await signedIn.onIn!();
    expect(chosenBrain()).toMatchObject({ label: "GPT-6.2 Sol from your ChatGPT plan", speaks: "codex" });
    expect(written()).toEqual(["Chose GPT-6.2 Sol from your ChatGPT plan", "Signed in to ChatGPT"]);
    await forgetWay(OWNER, "chatgpt");
    expect(signedIn.out).toBe(1);
    expect(chosenBrain()).toBeNull();
  });

  it("doesn't take over when the plan doesn't include this", async () => {
    changeSettings("brain", { id: "openai", model: "gpt-6.2-sol" });
    signedIn.models = [{ id: "gpt-6.2-sol", name: "GPT-6.2 Sol", line: "", contextLength: 272_000, maxOutput: null, vision: true, price: null }];
    answers = () => ({ status: 429, json: { error: { type: "usage_not_included" } } });
    await signInToPlan(OWNER);
    expect(await refused(signedIn.onIn!())).toBe("Your ChatGPT plan doesn't include this. It has to be a paid one, such as Plus or Pro.");
    expect(now()).toEqual(["openai", "gpt-6.2-sol"]);
  });
});
