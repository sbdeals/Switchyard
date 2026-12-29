import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const machine = vi.hoisted(() => ({ inside: true, card: undefined as unknown }));
const box = vi.hoisted(() => ({ at: "", free: 100 * 1024 ** 3, dropped: 0, running: false, killed: false, store: true }));
vi.mock("server-only", () => ({}));
vi.mock("../core/owner", () => ({ ownerOrRefusal: async () => ({ name: "Ada" }) }));
vi.mock("../assistant/change", () => ({ settle: async () => {} }));
vi.mock("./local", () => ({ follow: async () => {} }));
vi.mock("./machine", () => ({ COMPUTER: "host.docker.internal", lookAtMachine: async () => machine }));
vi.mock("./box", () => ({
  withKeeper: async (work: (at: string) => Promise<unknown>) => work(box.at), freeInStore: async () => box.free, dropPieces: async () => { box.dropped += 1; },
  hasStore: async () => box.store, bringEngine: async () => { box.running = true; return box.at; }, engineAddress: async () => (box.running ? box.at : null), restEngine: async () => { Object.assign(box, { running: false, killed: false }); }, endedForMemory: async () => box.killed,
}));
import { DELETE } from "@/app/api/agent/brain/models/route";
import { changeSettings, getSettings } from "../core/settings";
import { MODELS } from "./catalog";
import { ENGINES, findEngine, patience, PLACES, type Hooks } from "./engines";

type Handler = (request: { method: string; path: string; body: Record<string, unknown> }) => { status?: number; json?: unknown; lines?: unknown[]; text?: string; broken?: boolean } | undefined;
let answers: Handler = () => undefined;
const asked: { method: string; path: string; body: Record<string, unknown> }[] = [];
const server = http.createServer(async (req, res) => {
  let text = "";
  for await (const piece of req) text += piece;
  const request = { method: req.method!, path: req.url!, body: text ? JSON.parse(text) as Record<string, unknown> : {} };
  asked.push(request);
  const { status = 200, json, lines, text: plain, broken } = answers(request) ?? { status: 404, json: {} };
  res.writeHead(status, { "content-type": "application/json" });
  for (const line of lines ?? []) res.write(`${JSON.stringify(line)}\n`);
  if (broken) return void setTimeout(() => res.destroy(), 20);
  res.end(lines ? "" : plain ?? JSON.stringify(json));
});
const hooks = (over: Partial<Hooks> = {}): Hooks => ({ signal: new AbortController().signal, progress() {}, note() {}, ...over });
const [granite] = MODELS;
const paths = () => asked.map(({ method, path }) => `${method} ${path}`);

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  box.at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  patience.unit = 5;
});
afterAll(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => {
  asked.length = 0;
  answers = () => undefined;
  const nowhere = "http://127.0.0.1:9";
  Object.assign(PLACES, { ollama: nowhere, lmstudio: nowhere, docker: nowhere });
  Object.assign(machine, { inside: true, card: undefined });
  Object.assign(box, { free: 100 * 1024 ** 3, dropped: 0, running: false, killed: false, store: true });
  changeSettings("brain", { here: [] });
});

describe("finding what runs models", () => {
  it("is our own on Linux, without looking for others", async () => {
    Object.assign(machine, { inside: false, card: null });
    PLACES.ollama = box.at;
    expect((await findEngine())?.kind).toBe("own");
    expect(asked).toEqual([]);
  });

  it("is nothing on a Mac or on Windows where nothing is there", async () => {
    expect(await findEngine()).toBeNull();
  });

  it("is the owner's Ollama, also when it has no model yet", async () => {
    PLACES.ollama = box.at;
    answers = ({ path }) => (path === "/api/version" ? { json: { version: "0.40.26" } } : { json: { models: [] } });
    expect((await findEngine())?.kind).toBe("ollama");
  });

  it("is LM Studio only if it has a model, because models come to it in its own window", async () => {
    PLACES.lmstudio = box.at;
    PLACES.docker = `${box.at}/docker`;
    let models: unknown[] = [];
    answers = ({ path }) => (path.startsWith("/docker") ? { text: "Docker Model Runner is running" } : { json: { models } });
    expect((await findEngine())?.kind).toBe("docker");
    models = [{ type: "llm", key: "ibm/granite-4", max_context_length: 131_072, capabilities: { trained_for_tool_use: true } }];
    expect((await findEngine())?.kind).toBe("lmstudio");
  });
});

describe("our own engine", () => {
  it("gets a model, prepares it for long conversations and remembers that it is here", async () => {
    Object.assign(machine, { inside: false, card: null });
    answers = ({ path }) => (path === "/api/pull" ? { lines: [{ status: "pulling", digest: "sha256:a", completed: 10 }, { status: "success" }] } : { json: { status: "success" } });
    await ENGINES.own.get!(granite, hooks());
    expect(asked[1]).toMatchObject({ path: "/api/create", body: { model: "switchyard/granite4-tiny-h", from: "granite4:tiny-h", parameters: { num_ctx: 65_536, num_batch: 256 } } });
    expect(asked[1].body).not.toHaveProperty("parameters.temperature");
    expect(getSettings("brain").here).toEqual(["granite4:tiny-h"]);
    expect(await ENGINES.own.found()).toEqual([{ id: "granite4:tiny-h", name: "Granite 4", bytes: granite.bytes, vision: false }]);
  });

  it("tries again when the line breaks, and goes on from there", async () => {
    let tries = 0;
    const notes: string[] = [];
    answers = ({ path }) => {
      if (path !== "/api/pull") return { json: {} };
      tries += 1;
      return tries < 4 ? { lines: [{ status: "pulling", digest: "sha256:a", completed: tries * 100 }], broken: true } : { lines: [{ status: "success" }] };
    };
    await ENGINES.own.get!(granite, hooks({ note: (text) => notes.push(text) }));
    expect(tries).toBe(4);
    expect(notes).toContain("The connection broke off. Trying again");
  });

  it("gives up when nothing arrives any more, and says that what is here stays", async () => {
    let tries = 0;
    answers = () => { tries += 1; return { lines: [{ error: "read tcp: connection reset by peer" }] }; };
    await expect(ENGINES.own.get!(granite, hooks())).rejects.toThrow(/What is here already stays/);
    expect(tries).toBe(6);
    expect(getSettings("brain").here).toEqual([]);
  });

  it("clears the disk up when the download fills it", async () => {
    answers = () => ({ lines: [{ error: "write /store/models/blobs/x: no space left on device" }] });
    await expect(ENGINES.own.get!(granite, hooks())).rejects.toThrow("Your disk is nearly full, so the download was stopped and what was here already is gone again. Make some room, then get it again.");
    expect(box.dropped).toBe(1);
  });

  it("sleeps when there was no memory left, although it still lists the model, and starts afresh", async () => {
    answers = ({ path }) => (path === "/api/ps" ? { json: { models: [{ name: "switchyard/x:latest", size: 1 }] } } : { json: { done: true } });
    await ENGINES.own.wake("switchyard/x", 1, {});
    expect(await ENGINES.own.awake("switchyard/x")).toBe(true);
    box.killed = true;
    expect(await ENGINES.own.awake("switchyard/x")).toBe(false);
    await ENGINES.own.wake("switchyard/x", 1, {});
    expect(await ENGINES.own.awake("switchyard/x")).toBe(true);
  });

  it("stops at once when the owner wants that", async () => {
    const stop = new AbortController();
    answers = () => { setTimeout(() => stop.abort(), 5); return { lines: [{ error: "read tcp: connection reset by peer" }] }; };
    await expect(ENGINES.own.get!(granite, hooks({ signal: stop.signal }))).rejects.toMatchObject({ name: "AbortError" });
    expect(box.dropped).toBe(0);
  });
});

it("remembers when a model isn't there any more, so that it can be got again", async () => {
  changeSettings("brain", { here: ["granite4:tiny-h", "lfm3:1.7b"] });
  await expect(ENGINES.own.wake("switchyard/granite4-tiny-h", 1, {})).rejects.toThrow("The model isn't here anymore. Get it again.");
  expect(getSettings("brain").here).toEqual(["lfm3:1.7b"]);
  // On another computer, after everything was put back there. None of them came along.
  changeSettings("brain", { here: ["granite4:tiny-h", "lfm3:1.7b"] });
  Object.assign(box, { store: false, running: false });
  await expect(ENGINES.own.wake("switchyard/lfm3-1.7b", 1, {})).rejects.toThrow("The model isn't here anymore. Get it again.");
  expect(getSettings("brain").here).toEqual([]);
  expect(box.running).toBe(false);
});

describe("the owner's Ollama", () => {
  const entry = (name: string, more: object = {}) => ({ name, size: 5_000, capabilities: ["completion", "tools"], details: { context_length: 131_072 }, ...more });
  const id = "qwen3:8b";
  const local = { model: "switchyard/qwen3-8b", from: id, engine: "ollama", name: "Qwen 3", contextLength: 65_536, maxOutput: 4096, vision: false, price: null } as const;
  const request = (body: object) => DELETE(new Request("http://localhost/api/agent/brain/models", { method: "DELETE", body: JSON.stringify(body) }));

  it("disconnects the saved choice without deleting the original or its alias, even offline", async () => {
    changeSettings("brain", { id: "local", model: local.model, choices: { local } });
    expect((await request({ id, engine: "ollama", action: "disconnect" })).status).toBe(200);
    expect(getSettings("brain")).toMatchObject({ id: null, model: null });
    expect(getSettings("brain").choices.local).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it("requires an explicit delete on the matching engine, even if a download has just finished", async () => {
    PLACES.ollama = box.at;
    answers = ({ path }) => path === "/api/version" ? { json: { version: "0.40.26" } } : { json: { models: [entry(id)] } };
    changeSettings("brain", { id: "openai", model: "gpt-5", choices: { local }, pieces: { [id]: 42 } });
    expect((await request({ id })).status).toBe(400);
    expect((await request({ id, engine: "ollama" })).status).toBe(400);
    expect((await request({ id, engine: "docker", action: "delete" })).status).toBe(409);
    expect((await request({ id, engine: "ollama", action: "discard" })).status).toBe(409);
    expect((await request({ id: "another", engine: "ollama", action: "disconnect" })).status).toBe(409);
    expect(getSettings("brain").choices.local).toEqual(local);
    expect((await request({ id, engine: "ollama", action: "disconnect" })).status).toBe(200);
    expect(getSettings("brain")).toMatchObject({ id: "openai", model: "gpt-5" });
    expect(getSettings("brain").choices.local).toBeUndefined();
    expect(asked.filter(({ method }) => method !== "GET")).toEqual([]);
    expect((await request({ id, engine: "ollama", action: "delete" })).status).toBe(200);
    expect(asked.filter(({ method }) => method === "DELETE").map(({ body }) => body.model)).toEqual([local.model, id]);
    expect(getSettings("brain").pieces).toEqual({});
  });

  it("gives the memory back before it removes a model, because afterwards nobody could", async () => {
    PLACES.ollama = box.at;
    answers = () => ({ json: {} });
    await ENGINES.ollama.remove("qwen3:8b");
    expect(asked.map(({ path, body }) => [path, body])).toEqual([
      ["/api/generate", { model: "switchyard/qwen3-8b", keep_alive: 0, stream: false }],
      ["/api/delete", { model: "switchyard/qwen3-8b" }],
      ["/api/delete", { model: "qwen3:8b" }],
    ]);
  });

  it("shows what is there, and why something can't be used", async () => {
    PLACES.ollama = box.at;
    answers = () => ({ json: { models: [
      entry("qwen3:8b"), entry("switchyard/qwen3-8b:latest"), entry("llama2:latest", { capabilities: ["completion"] }), entry("gemma4:cloud", { remote_host: "https://ollama.com" }), entry("old:7b", { details: { context_length: 8_192 } }),
    ] } });
    expect(await ENGINES.ollama.found()).toEqual([
      { id: "qwen3:8b", name: "qwen3:8b", bytes: 5_000, vision: false },
      expect.objectContaining({ id: "llama2", whyNot: expect.stringMatching(/tools/) }),
      expect.objectContaining({ id: "gemma4:cloud", whyNot: expect.stringMatching(/own servers/) }),
      expect.objectContaining({ id: "old:7b", whyNot: expect.stringMatching(/forgets/) }),
    ]);
  });

  it("never takes one that passes the questions on, whatever it is called", async () => {
    PLACES.ollama = box.at;
    answers = () => ({ json: { models: [entry("granite4:tiny-h", { remote_model: "gemma4" })] } });
    await expect(ENGINES.ollama.take("granite4:tiny-h")).rejects.toThrow(/passes the questions on/);
    expect(paths()).toEqual(["GET /api/tags"]);
  });

  it("prepares it for the processor when no graphics card helps", async () => {
    PLACES.ollama = box.at;
    let onCard = 0;
    answers = ({ path }) => (path === "/api/ps" ? { json: { models: [{ name: "switchyard/x:latest", size: 100, size_vram: onCard, context_length: 65_536 }] } } : { json: {} });
    await ENGINES.ollama.wake("switchyard/x", 0, {});
    expect(paths()).toEqual(["POST /api/generate", "GET /api/ps", "POST /api/create", "POST /api/generate"]);
    expect(asked[2].body).toMatchObject({ from: "switchyard/x", parameters: { num_batch: 256 } });
    asked.length = 0;
    onCard = 100;
    await ENGINES.ollama.wake("switchyard/x", 0, {});
    expect(paths()).toEqual(["POST /api/generate", "GET /api/ps"]);
  });

  it("keeps it loaded, because after a nap it would have to read everything again", async () => {
    PLACES.ollama = box.at;
    answers = () => ({ json: { models: [] } });
    await ENGINES.ollama.wake("switchyard/x", 0, {});
    expect(asked[0].body).toMatchObject({ model: "switchyard/x", keep_alive: -1 });
  });

  it("says that it is gone when it is", async () => {
    expect(await ENGINES.ollama.awake("switchyard/x")).toBeNull();
    PLACES.ollama = box.at;
    answers = () => ({ json: { models: [] } });
    expect(await ENGINES.ollama.awake("switchyard/x")).toBe(false);
  });
});

describe("LM Studio", () => {
  const model = (key: string, more: object = {}) => ({ type: "llm", key, max_context_length: 131_072, loaded_instances: [], capabilities: { vision: false, trained_for_tool_use: true }, ...more });

  it("loads a model again if it was loaded with too little room", async () => {
    PLACES.lmstudio = box.at;
    answers = ({ path }) => (path === "/api/v1/models" ? { json: { models: [model("ibm/granite-4", { loaded_instances: [{ id: "one", config: { context_length: 4_096 } }] })] } } : { json: {} });
    await ENGINES.lmstudio.wake("ibm/granite-4", 0, {});
    expect(asked.slice(1)).toEqual([
      { method: "POST", path: "/api/v1/models/unload", body: { instance_id: "one" } },
      { method: "POST", path: "/api/v1/models/load", body: { model: "ibm/granite-4", context_length: 65_536 } },
    ]);
  });

  it("counts as awake only with enough room, so one that the owner opened by hand is loaded again", async () => {
    PLACES.lmstudio = box.at;
    const opened = (...rooms: (number | undefined)[]) => {
      answers = () => ({ json: { models: [model("ibm/granite-4", { loaded_instances: rooms.map((context_length, i) => ({ id: `${i}`, config: { context_length } })) })] } });
      return ENGINES.lmstudio.awake("ibm/granite-4");
    };
    expect(await opened()).toBe(false);
    expect(await opened(4_096)).toBe(false);
    expect(await opened(4_096, 65_536)).toBe(true);
    // It doesn't say. To load it again and again would be worse.
    expect(await opened(undefined)).toBe(true);
  });

  it("is found with its tokens switched on, and says what to do then", async () => {
    PLACES.lmstudio = box.at;
    answers = () => ({ status: 401, json: { error: "unauthorized" } });
    expect(await ENGINES.lmstudio.there()).toBe(true);
    await expect(ENGINES.lmstudio.found()).rejects.toThrow(/LM Studio asks for a token/);
  });
});

describe("Docker's model runner", () => {
  it("gets a model and tells how far it is", async () => {
    PLACES.docker = box.at;
    const seen: number[] = [];
    answers = ({ path }) => (path === "/models/create" ? { lines: [
      { type: "progress", layer: { id: "a", size: 100, current: 40 } }, { type: "progress", layer: { id: "b", size: 10, current: 10 } }, { type: "progress", layer: { id: "a", size: 100, current: 100 } }, { type: "success" },
    ] } : undefined);
    await ENGINES.docker.get!(granite, hooks({ progress: (bytes) => seen.push(bytes) }));
    expect(asked[0].body).toEqual({ from: "ai/granite4:h-tiny" });
    expect(seen).toEqual([40, 50, 110, 110]);
  });

  it("isn't taken for an Ollama, although it answers like one", async () => {
    PLACES.docker = box.at;
    answers = ({ path }) => (path === "/" ? { text: "Docker Model Runner is running" } : path === "/engines/v1/models" ? { json: { data: [{ id: "docker.io/ai/lfm3:1.7b-q4_K_M" }] } } : { json: { version: "0.1.0" } });
    expect((await findEngine())?.kind).toBe("docker");
    expect(await ENGINES.docker.found()).toEqual([{ id: "lfm3:1.7b", name: "LFM 3", bytes: 1_099_638_463, vision: false }]);
    expect(await ENGINES.docker.take("lfm3:1.7b")).toBe("ai/lfm3:1.7b-q4_K_M");
  });
});
