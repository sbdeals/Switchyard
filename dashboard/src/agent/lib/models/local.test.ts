import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const engine = vi.hoisted(() => ({ loaded: null as string | null, running: true, log: [] as string[], killed: false, use: 0, wakes: null as null | (() => Promise<void>), others: false }));
const machine = vi.hoisted(() => ({ free: 8 * 1024 ** 3 }));
const model = vi.hoisted(() => ({ answer: null as null | ((body: { messages: { content: string }[]; tools: unknown[]; max_tokens: number }, signal?: AbortSignal) => Promise<unknown>) }));
const words = vi.hoisted(() => ({ text: "You are Friday." }));
vi.mock("server-only", () => ({}));
vi.mock("./machine", () => ({ lookAtMachine: async () => machine }));
vi.mock("./box", () => ({ engineUse: async () => engine.use, endedForMemory: async () => engine.killed }));
vi.mock("./first-words", () => ({
  switchyardTools: async () => [{ type: "function", function: { name: "mcp__switchyard__add_app" } }, { type: "function", function: { name: "mcp__switchyard__list_apps" } }],
  firstWords: async (brain: { model: string }) => ({ system: `${words.text} ${brain.model}`, tools: [], hash: `${words.text} ${brain.model}` }),
}));
vi.mock("./engines", () => {
  class NoMemory extends Error {}
  const one = (kind: string, name: string) => ({
    kind, name, chat: async () => "http://engine/v1",
    awake: async (id: string) => (engine.running ? !engine.killed && engine.loaded === id : null),
    taken: async () => engine.others,
    wake: async (id: string) => { engine.log.push(`wake ${id}`); await engine.wakes?.(); Object.assign(engine, { loaded: id, running: true, killed: false }); },
    rest: async () => { engine.log.push("rest"); engine.loaded = null; },
  });
  return { NoMemory, ENGINES: { own: one("own", "Our engine"), ollama: one("ollama", "Ollama") }, modelOf: (id: string) => ({ "granite4:tiny-h": { bytes: 4 * 1024 ** 3, context: 100, measured: 4_500 }, "lfm3:1.7b": { bytes: 1024 ** 3, context: 100, measured: 1_800 } })[id] };
});
vi.mock("./say", async (original) => ({
  ...await original<typeof import("./say")>(),
  say: async (_: unknown, body: { model: string; messages: { content: string }[]; tools: unknown[]; max_tokens: number }, signal?: AbortSignal) => {
    engine.log.push(`${body.max_tokens === 1 ? "read" : "try"} ${body.model}`);
    const words = { calls: [], text: "1, 2, 3", read: 1_000, wrote: 31, readMs: 10_000, ms: 13_000 };
    return await model.answer?.(body, signal) ?? (body.tools && body.max_tokens > 1 ? { ...words, ...TOOL } : words);
  },
}));
/** The call of a tool comes in one piece, words come one by one. */
const TOOL = vi.hoisted(() => ({ calls: [{ name: "list_apps", input: "{}" }], text: "", read: 160, wrote: 20, readMs: 5_999, ms: 6_000 }));
import { Refusal } from "../core/route";
import { changeSettings, DEFAULT_SETTINGS } from "../core/settings";
import { NoMemory } from "./engines";
import { follow, forgetLocal, forgetWords, hasRead, localReady, newLetters, readsHere, tryOut, wakeAgain, whyItFailed } from "./local";
import { brainState, forgetState, question } from "./state";
import type { Chosen } from "./types";

const granite: Chosen = { model: "switchyard/granite", name: "Granite 4", contextLength: 65_536, maxOutput: 4_096, vision: false, price: null, engine: "own", from: "granite4:tiny-h" };
const lfm: Chosen = { ...granite, model: "switchyard/lfm", name: "LFM 3", from: "lfm3:1.7b" };
const choose = (chosen: Chosen) => changeSettings("brain", { id: "local", model: chosen.model, choices: { local: chosen } });
const steps = (signal = new AbortController().signal) => { const notes: string[] = []; return { signal, notes, step: (_: number, note: string) => { if (notes.at(-1) !== note) notes.push(note); } }; };
const never = new AbortController().signal;
const HASH = "You are Friday. switchyard/granite";
/** Until somebody stops it. */
const readsForEver: typeof model.answer = (_, signal) => new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)));
const line = () => { const { stage, text } = brainState(); return `${stage}: ${text}`; };

beforeEach(() => {
  forgetLocal();
  forgetState();
  changeSettings("brain", DEFAULT_SETTINGS.brain);
  Object.assign(engine, { loaded: null, running: true, log: [], killed: false, use: 0, wakes: null, others: false });
  machine.free = 8 * 1024 ** 3;
  model.answer = null;
  words.text = "You are Friday.";
});
afterEach(() => { vi.useRealTimers(); });

describe("trying a new model", () => {
  it("is loaded, tried with a real tool, and reads its instructions before it is used", async () => {
    const seen = steps();
    let used: Chosen | null = null;
    await tryOut(granite, seen, (tried) => { used = tried; choose(tried); });
    await follow();
    expect(engine.log).toEqual(["wake switchyard/granite", "try switchyard/granite", "try switchyard/granite", "read switchyard/granite"]);
    expect(seen.notes).toEqual(["Waking it up", "Trying it out with one of Switchyard's tools", "It reads its instructions: a few seconds left"]);
    expect(used).toMatchObject({ reads: 100, writes: 10 });
    expect(readsHere()).toBe(100);
    expect(line()).toBe("ready: Granite 4 on this computer is ready.");
  });

  it("is timed with plain words, because the call of a tool comes in one piece", async () => {
    // Its instructions were in its memory already.
    const words = { calls: [], text: "1, 2, 3", read: 4, wrote: 31, readMs: 200, ms: 3_200 };
    const timed = async (tool: object) => { let used: Chosen | null = null; model.answer = async (body) => (body.tools && body.max_tokens > 1 ? tool : words); await tryOut(granite, steps(), (tried) => { used = tried; }); return used; };
    expect(await timed(TOOL)).toMatchObject({ reads: 40, writes: 10 });
    expect(await timed({ ...TOOL, read: 4 })).not.toHaveProperty("reads");
  });

  it("gets a second chance with other words, and isn't used if it can't use the tool", async () => {
    let tries = 0;
    model.answer = async () => { tries += 1; return { calls: tries === 2 ? [{ name: "list_apps", input: "" }] : [], text: "I can't", read: 80, wrote: 3, readMs: 100, ms: 200 }; };
    await tryOut(granite, steps(), choose);
    // Twice with the tool, once with plain words, and its instructions.
    expect(tries).toBe(4);
    model.answer = async () => ({ calls: [], text: "Sure.", read: 80, wrote: 3, readMs: 100, ms: 200 });
    const use = vi.fn();
    await expect(tryOut(lfm, steps(), use)).rejects.toThrow("LFM 3 was tried with one of Switchyard's tools and couldn't use it. Choose another model.");
    expect(use).not.toHaveBeenCalled();
  });

  it("gives the memory back when it is stopped while it is still being loaded", async () => {
    const stop = new AbortController();
    engine.wakes = async () => { stop.abort(); throw stop.signal.reason; };
    await expect(tryOut(granite, steps(stop.signal), choose)).rejects.toMatchObject({ name: "AbortError" });
    await follow();
    expect(engine.log).toEqual(["wake switchyard/granite", "rest"]);
  });

  it("gives the place back to the one that answered before if it fails", async () => {
    choose(granite);
    await follow();
    engine.log.length = 0;
    model.answer = async (body) => (body.max_tokens === 1 ? null : { calls: [], text: "", read: 1, wrote: 1, readMs: 1, ms: 1 });
    await expect(tryOut(lfm, steps(), choose)).rejects.toThrow();
    await follow();
    expect(engine.log).toEqual(["wake switchyard/lfm", "try switchyard/lfm", "try switchyard/lfm", "wake switchyard/granite", "read switchyard/granite"]);
    expect(line()).toBe("ready: Granite 4 on this computer is ready.");
  });

  it("comes next when the other one is just being loaded, and a question waits for it", async () => {
    choose(granite);
    let loaded = () => {};
    engine.wakes = () => new Promise((resolve) => { loaded = resolve; });
    const asked = localReady(HASH, never);
    await vi.waitFor(() => expect(engine.log).toEqual(["wake switchyard/granite"]));
    engine.wakes = null;
    const done = tryOut(lfm, steps(), choose);
    loaded();
    await Promise.all([done, asked]);
    expect(engine.log).toEqual(["wake switchyard/granite", "wake switchyard/lfm", "try switchyard/lfm", "try switchyard/lfm", "read switchyard/lfm"]);
    expect(line()).toBe("ready: LFM 3 on this computer is ready.");
  });

  it("waits until the answer of the other one is finished", async () => {
    choose(granite);
    await follow();
    engine.log.length = 0;
    const now = question({ name: "Granite 4", local: true }, () => {});
    const seen = steps();
    const done = tryOut(lfm, seen, choose);
    await vi.waitFor(() => expect(seen.notes).toEqual(["Waits until the answer is finished"]));
    expect(engine.log).toEqual([]);
    now.end();
    await done;
    expect(engine.log[0]).toBe("wake switchyard/lfm");
  });

  it("doesn't wait until the one before has read all of its instructions", async () => {
    choose(granite);
    model.answer = readsForEver;
    void follow();
    await vi.waitFor(() => expect(engine.log).toContain("read switchyard/granite"));
    model.answer = null;
    await tryOut(lfm, steps(), choose);
    await follow();
    expect(engine.log).toEqual(["wake switchyard/granite", "read switchyard/granite", "wake switchyard/lfm", "try switchyard/lfm", "try switchyard/lfm", "read switchyard/lfm"]);
    expect(line()).toBe("ready: LFM 3 on this computer is ready.");
  });

  it("says how much memory is missing instead of trying", async () => {
    machine.free = 3 * 1024 ** 3;
    await expect(tryOut(granite, steps(), choose)).rejects.toThrow("There isn't enough memory for Granite 4: it needs 4.4 GB, and 3 GB are free. Stop an app you don't need, or choose a smaller model.");
    expect(engine.log).toEqual([]);
    // What the engine holds now is free again when the model changes.
    engine.use = 2 * 1024 ** 3;
    await tryOut(granite, steps(), choose);
  });

  it("stops when the owner says so", async () => {
    const stop = new AbortController();
    model.answer = (_, signal) => new Promise((_, reject) => { signal!.addEventListener("abort", () => reject(signal!.reason)); stop.abort(); });
    await expect(tryOut(granite, steps(stop.signal), choose)).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("staying awake", () => {
  it("wakes up after a restart and reads its instructions, once", async () => {
    choose(granite);
    await follow();
    await follow();
    expect(engine.log).toEqual(["wake switchyard/granite", "read switchyard/granite"]);
  });

  it("only reads again when it is still loaded after Switchyard was started again", async () => {
    choose(granite);
    engine.loaded = granite.model;
    await follow();
    expect(engine.log).toEqual(["read switchyard/granite"]);
  });

  it("reads its instructions again when they change, but not in the middle of an answer", async () => {
    choose(granite);
    await follow();
    engine.log.length = 0;
    words.text = "You are Jarvis.";
    forgetWords();
    const now = question({ name: "Granite 4", local: true }, () => {});
    await follow();
    expect(engine.log).toEqual([]);
    now.end();
    await follow();
    expect(engine.log).toEqual(["read switchyard/granite"]);
  });

  it("doesn't read what it has just read with a question", async () => {
    choose(granite);
    await follow();
    engine.log.length = 0;
    words.text = "You are Jarvis.";
    forgetWords();
    hasRead([{ hash: "You are Jarvis. switchyard/granite" }]);
    await follow();
    expect(engine.log).toEqual([]);
  });

  it("leaves new instructions until the assistant has been quiet for a while", async () => {
    choose(granite);
    await follow();
    engine.log.length = 0;
    await localReady(HASH, never);
    words.text = "You are Jarvis.";
    forgetWords();
    await follow();
    expect(engine.log).toEqual([]);
    vi.useFakeTimers({ now: Date.now() + 46_000, toFake: ["Date"] });
    await follow();
    expect(engine.log).toEqual(["read switchyard/granite"]);
  });

  it("knows how much of a question is new to it", async () => {
    const parts = [{ hash: "a", letters: 18_000 }, { hash: "b", letters: 40 }, { hash: "c", letters: 700 }];
    choose(granite);
    await follow();
    expect(newLetters(parts)).toBe(18_740);
    hasRead(parts.slice(0, 2));
    expect(newLetters(parts)).toBe(700);
    expect(newLetters([parts[0], { hash: "x", letters: 30 }])).toBe(30);
    // Another one hasn't read anything.
    engine.loaded = null;
    await follow();
    expect(newLetters(parts)).toBe(18_740);
  });

  it("gives the memory back when somebody else answers, also what was left over from before", async () => {
    choose(granite);
    await follow();
    changeSettings("brain", { id: "openai", model: "gpt-6.2-sol" });
    await follow();
    await follow();
    expect(engine.log.slice(2)).toEqual(["rest"]);
    forgetLocal();
    engine.loaded = granite.model;
    await follow();
    expect(engine.log.slice(2)).toEqual(["rest", "rest"]);
    // Private mode brings it back.
    changeSettings("brain", { private: true });
    await follow();
    expect(engine.loaded).toBe(granite.model);
  });

  it("gives it back at once, also when it was still reading its instructions", async () => {
    choose(granite);
    model.answer = readsForEver;
    const first = follow();
    await vi.waitFor(() => expect(engine.log).toContain("read switchyard/granite"));
    changeSettings("brain", { id: "openai", model: "gpt-6.2-sol" });
    void follow();
    await first;
    expect(engine.log).toEqual(["wake switchyard/granite", "read switchyard/granite", "rest"]);
  });

  it("notices when the owner's program is closed, and when it is back", async () => {
    choose({ ...granite, engine: "ollama" });
    await follow();
    engine.running = false;
    await follow();
    expect(line()).toBe("gone: Ollama isn't running on this computer. Start it, and Granite 4 is back.");
    Object.assign(engine, { running: true, loaded: null });
    await follow();
    expect(line()).toBe("ready: Granite 4 on this computer is ready.");
  });

  it("doesn't push out another model that the owner works with", async () => {
    choose({ ...granite, engine: "ollama" });
    await follow();
    engine.log.length = 0;
    Object.assign(engine, { loaded: "their-model", others: true });
    await follow();
    expect(engine.log).toEqual([]);
    expect(line()).toBe("ready: Granite 4 on this computer is ready.");
  });
});

describe("running out of memory", () => {
  it("waits until there is room, and says so", async () => {
    choose(granite);
    machine.free = 3 * 1024 ** 3;
    await follow();
    expect(line()).toBe("memory: There isn't enough memory for Granite 4 right now: it needs 4.4 GB, and 3 GB are free. Stop an app you don't need, or choose a smaller model. It wakes up as soon as there is room.");
    machine.free = 6 * 1024 ** 3;
    await follow();
    expect(line()).toBe("ready: Granite 4 on this computer is ready.");
  });

  it("comes back once by itself, then leaves it to the owner", async () => {
    choose(granite);
    await follow();
    engine.killed = true;
    expect(await whyItFailed("model runner has unexpectedly stopped")).toEqual({ text: "Granite 4 ran out of memory. It wakes up again when there is room.", again: true });
    await follow();
    expect(line()).toBe("ready: Granite 4 on this computer is ready.");
    engine.killed = true;
    await follow();
    expect(line()).toMatch(/^memory: Granite 4 ran out of memory twice in a short time, so it rests now\./);
    engine.log.length = 0;
    await follow();
    expect(engine.log).toEqual([]);
    await expect(localReady(HASH, never)).rejects.toThrow(/ran out of memory twice/);
    await wakeAgain();
    expect(line()).toBe("ready: Granite 4 on this computer is ready.");
  });

  it("also says so when the engine finds out while it loads", async () => {
    choose(granite);
    engine.wakes = async () => { throw new NoMemory(); };
    await follow();
    expect(line()).toMatch(/^memory: There isn't enough memory for Granite 4 right now\./);
  });

  it("says once that it isn't there any more, and doesn't wake up again and again in words", async () => {
    const meanwhile: string[] = [];
    choose(granite);
    engine.wakes = async () => { meanwhile.push(line()); throw new Refusal("The model isn't here anymore. Get it again.", 404); };
    await follow();
    await follow();
    expect(line()).toBe("gone: The model isn't here anymore. Get it again.");
    await wakeAgain();
    expect(meanwhile).toEqual(["waking: Granite 4 is waking up.", line(), "waking: Granite 4 is waking up."]);
  });

  it("doesn't try for ever when it falls over for no known reason", async () => {
    choose(granite);
    for (let i = 0; i < 2; i += 1) { await follow(); engine.loaded = null; }
    await follow();
    engine.loaded = null;
    await follow();
    expect(line()).toBe("gone: Granite 4 stopped again and again, so it rests now. Wake it up, or choose another model.");
  });

  it("doesn't blame the engine for one question it can't answer", async () => {
    choose(granite);
    await follow();
    expect(await whyItFailed("invalid tool call")).toEqual({ text: "Granite 4 couldn't answer this. Say it in other words, or start a new conversation.", again: false });
    expect(line()).toBe("ready: Granite 4 on this computer is ready.");
  });
});

describe("a question while it is waking up", () => {
  it("waits for the reading that it needs itself", async () => {
    choose(granite);
    let end = () => {};
    model.answer = () => new Promise((resolve) => { end = () => resolve(null); });
    void follow();
    await vi.waitFor(() => expect(engine.log).toContain("read switchyard/granite"));
    let ready = false;
    const asked = localReady(HASH, never).then(() => { ready = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ready).toBe(false);
    end();
    await asked;
    expect(engine.log).toHaveLength(2);
  });

  it("doesn't wait for a reading that doesn't help it", async () => {
    choose(granite);
    model.answer = readsForEver;
    void follow();
    await vi.waitFor(() => expect(engine.log).toContain("read switchyard/granite"));
    await localReady("an older conversation", never);
    expect(line()).toBe("ready: Granite 4 on this computer is ready.");
    // When it has time, it reads them after all.
    model.answer = null;
    await follow();
    expect(engine.log).toEqual(["wake switchyard/granite", "read switchyard/granite", "read switchyard/granite"]);
  });

  it("doesn't let it read something else first when it wakes up", async () => {
    choose(granite);
    await localReady("an older conversation", never);
    expect(engine.log).toEqual(["wake switchyard/granite"]);
    expect(line()).toBe("ready: Granite 4 on this computer is ready.");
  });

  it("isn't an answer on its way, so another model doesn't wait for it", async () => {
    choose(granite);
    model.answer = readsForEver;
    void follow();
    await vi.waitFor(() => expect(engine.log).toContain("read switchyard/granite"));
    const mine = question({ name: "Granite 4", local: true }, () => {});
    const asked = localReady(HASH, never).then(() => { mine.end(); });
    model.answer = null;
    const seen = steps();
    await tryOut(lfm, seen, choose);
    await asked;
    expect(seen.notes).not.toContain("Waits until the answer is finished");
    expect(line()).toBe("ready: LFM 3 on this computer is ready.");
  });

  it("ends at once when the owner chooses somebody outside, however long the model still needs", async () => {
    for (const stage of ["wake", "read"]) {
      forgetLocal();
      Object.assign(engine, { loaded: null, log: [], wakes: null });
      choose(granite);
      let loaded = () => {};
      if (stage === "wake") engine.wakes = () => new Promise((resolve) => { loaded = resolve; });
      model.answer = readsForEver;
      const mine = question({ name: "Granite 4", local: true }, () => {});
      const asked = localReady(HASH, never).then(() => { mine.end(); });
      await vi.waitFor(() => expect(engine.log.at(-1)).toBe(`${stage} switchyard/granite`));
      changeSettings("brain", { id: "openai", model: "gpt-6.2-sol" });
      const followed = follow();
      // Who answers now, the one who asked finds out.
      await asked;
      loaded();
      await followed;
      await follow();
      // Nobody needs what it would have read.
      expect(engine.log).toEqual(["wake switchyard/granite", ...(stage === "read" ? ["read switchyard/granite"] : []), "rest"]);
    }
  });

  it("wakes it if nobody has yet, and ends when the asker leaves", async () => {
    choose(granite);
    await localReady(HASH, never);
    expect(engine.log).toEqual(["wake switchyard/granite", "read switchyard/granite"]);
    forgetLocal();
    engine.loaded = null;
    engine.wakes = () => new Promise(() => {});
    const leave = new AbortController();
    const asked = localReady(HASH, leave.signal);
    leave.abort();
    await expect(asked).rejects.toMatchObject({ name: "AbortError" });
  });
});
