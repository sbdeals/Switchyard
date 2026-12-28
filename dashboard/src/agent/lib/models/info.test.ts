import { beforeEach, describe, expect, it, vi } from "vitest";

const GB = 1024 ** 3;
const machine = vi.hoisted(() => ({ total: 16 * 1024 ** 3 as number | null, free: 5 * 1024 ** 3 as number | null, disk: 100 * 1024 ** 3 as number | null, inside: false, processors: 4, card: null as null | undefined }));
const engine = vi.hoisted(() => ({ kind: "own" as string | null, name: "Switchyard's own engine", use: 0, found: [] as object[], gets: true }));
const lists = vi.hoisted(() => ({ asked: [] as string[], answer: async (id: string): Promise<object[]> => { void id; return []; } }));
vi.mock("server-only", () => ({}));
vi.mock("./machine", () => ({ lookAtMachine: async () => machine, describeMachine: ({ free }: { free: number | null }) => `This computer has ${free === null ? "some" : Math.round(free / 1024 ** 3)} GB for a brain.` }));
vi.mock("./box", () => ({ engineUse: async () => engine.use }));
vi.mock("./engines", () => ({ findEngine: async () => engine.kind && { kind: engine.kind, name: engine.name, get: engine.gets ? async () => {} : null, found: async () => engine.found } }));
vi.mock("./offered", async (original) => ({ ...await original<typeof import("./offered")>(), offered: async (id: string) => { lists.asked.push(id); return lists.answer(id); } }));
import { currentAssistant } from "../assistant/current";
import { all } from "../core/db";
import { changeSettings, DEFAULT_SETTINGS } from "../core/settings";
import { putSecret } from "../core/vault";
import { brainInfo } from "./info";
import { DEFAULT_OPTIONS } from "./options";
import { forgetPlan } from "./plan";
import { forgetState, howItIs } from "./state";
import type { BrainId, Chosen } from "./types";

const granite: Chosen = { model: "switchyard/granite4-tiny-h", from: "granite4:tiny-h", name: "Granite 4", contextLength: 65_536, maxOutput: 4_096, vision: false, price: null, engine: "own" };
const opus: Chosen = { model: "claude-opus-5-6", name: "Claude Opus 5.6", contextLength: 1_000_000, maxOutput: 128_000, vision: true, price: { input: 4, output: 20, cached: 0.2 } };
const way = async (id: BrainId) => (await brainInfo()).ways.find((one) => one.id === id)!;
const model = async (id: string) => (await way("local")).models.find((one) => one.id === id)!;

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "for-tests-only-0123456789abcdef");
  for (const table of ["secrets", "model_usage"]) all(`DELETE FROM ${table}`);
  changeSettings("brain", { ...DEFAULT_SETTINGS.brain, choices: { local: undefined, anthropic: undefined, custom: undefined } });
  Object.assign(machine, { total: 16 * GB, free: 5 * GB, disk: 100 * GB, inside: false, card: null });
  Object.assign(engine, { kind: "own", name: "Switchyard's own engine", use: 0, found: [], gets: true });
  Object.assign(lists, { asked: [], answer: async () => [] });
  forgetState();
  forgetPlan();
});

describe("what the page shows", () => {
  it("has all ways, and says that nothing is chosen", async () => {
    const { state, active, leaves, ways, engine: runs, signIn, month } = await brainInfo();
    expect([state.stage, active, leaves]).toEqual(["none", null, "Nothing answers yet, so no question leaves this computer."]);
    expect(ways.map(({ id, kind, ready }) => [id, kind, ready])).toEqual([
      ["local", "local", false], ["chatgpt", "plan", false], ["openai", "key", false], ["anthropic", "key", false], ["google", "key", false], ["openrouter", "key", false], ["custom", "custom", false],
    ]);
    expect(runs).toEqual({ kind: "own", name: "Switchyard's own engine", needsProgram: false, gets: true, card: false, computer: "This computer has 5 GB for a brain." });
    expect(signIn).toEqual({ state: "out" });
    expect(month).toEqual({ cost: 0, unpriced: 0, by: [] });
    // Nobody outside hears of it when the owner only looks at the page.
    expect(lists.asked).toEqual([]);
    expect((await way("anthropic")).models[0]).toMatchObject({ id: "claude-opus-5-6", perQuestion: expect.closeTo(0.0808, 3) as number, recommended: true });
  });

  it("counts the memory of the model that is awake as free", async () => {
    expect((await model("granite4:tiny-h")).fits).toBe("tight");
    machine.free = 2 * GB;
    expect((await model("granite4:tiny-h")).fits).toBe("no");
    engine.use = 5 * GB;
    expect(await model("granite4:tiny-h")).toMatchObject({ fits: "well", recommended: true });
    expect((await brainInfo()).engine.computer).toBe("This computer has 7 GB for a brain.");
  });

  it("knows whether a graphics card helps, or that this can't be known", async () => {
    const card = async (one: unknown) => { machine.card = one as null; return (await brainInfo()).engine.card; };
    expect([await card({ usable: true }), await card({ usable: false }), await card(null), await card(undefined)]).toEqual([true, false, false, null]);
  });

  it("knows what is here, what is running, and what broke off", async () => {
    engine.found = [{ id: "granite4:tiny-h", name: "Granite 4", bytes: 4e9, vision: false }];
    changeSettings("brain", { id: "local", model: granite.model, choices: { local: { ...granite, writes: 12 } }, pieces: { "lfm3:1.7b": 5e8, "granite4:tiny-h": 1 } });
    expect(await model("granite4:tiny-h")).toMatchObject({ installed: true, running: true, tools: true, writes: 12 });
    expect(await model("granite4:tiny-h")).not.toHaveProperty("pieces");
    expect(await model("lfm3:1.7b")).toMatchObject({ installed: false, pieces: 5e8 });
    howItIs({ stage: "waking", doing: "is waking up" });
    expect((await model("granite4:tiny-h")).running).toBe(false);
    const { active, leaves, ways } = await brainInfo();
    expect(active).toMatchObject({ id: "local", label: "Granite 4 on this computer", local: true, model: granite.model, speaks: "chat", options: DEFAULT_OPTIONS });
    expect(leaves).toBe("Your questions never leave this computer.");
    expect(ways[0]).toMatchObject({ ready: true, model: "granite4:tiny-h" });
  });

  it("offers what the owner's own program has, and says why something can't be used", async () => {
    Object.assign(machine, { inside: true, card: undefined, free: null, disk: null });
    Object.assign(engine, { kind: "ollama", name: "Ollama", found: [
      { id: "granite4:tiny-h", name: "Granite 4", bytes: 4e9, vision: false }, { id: "mine:8b", name: "mine:8b", bytes: 5e9, vision: true }, { id: "far:cloud", name: "far:cloud", bytes: 300, vision: false, whyNot: "It isn't on this computer." },
    ] });
    expect(await model("mine:8b")).toMatchObject({ installed: true, vision: true, fits: "tight", line: "Already in Ollama." });
    expect(await model("far:cloud")).toMatchObject({ fits: "no", why: "It isn't on this computer." });
    expect((await way("local")).models.filter(({ id }) => id === "granite4:tiny-h")).toHaveLength(1);
    // LM Studio gets its models itself, and doesn't always say how big they are.
    Object.assign(engine, { kind: "lmstudio", name: "LM Studio", gets: false, found: [{ id: "qwen", name: "Qwen", bytes: null, vision: false }] });
    expect((await way("local")).models).toEqual([{ id: "qwen", name: "Qwen", line: "Already in LM Studio.", installed: true, vision: false, fits: undefined, why: "How much memory it needs can't be seen from here." }]);
    engine.kind = null;
    const { engine: none, ways } = await brainInfo();
    expect(none).toMatchObject({ kind: null, needsProgram: true, gets: false });
    expect(ways[0].models.length).toBeGreaterThan(3);
  });

  it("shows only as much of a key as is needed to know it again", async () => {
    putSecret("brain.anthropic", "sk-ant-api03-0123456789abcdef");
    changeSettings("brain", { id: "anthropic", model: opus.model, choices: { anthropic: { ...opus, model: "claude-of-last-year", name: "Claude of last year" } } });
    lists.answer = async () => [{ ...opus, id: opus.model, line: "Clever." }];
    const info = await brainInfo();
    expect(JSON.stringify(info)).not.toContain("0123456789");
    const claude = info.ways.find(({ id }) => id === "anthropic")!;
    expect(claude).toMatchObject({ keyHint: "sk-a…cdef", ready: true });
    expect(claude.models.map(({ id }) => id)).toEqual(["claude-of-last-year", "claude-opus-5-6"]);
    expect(lists.asked).toEqual(["anthropic"]);
    // Its company can't be asked right now: what is known has to do.
    lists.answer = async () => { throw new Error("Anthropic didn't accept this key."); };
    expect(await way("anthropic")).toMatchObject({ problem: "Anthropic didn't accept this key." });
    expect((await way("anthropic")).models.length).toBeGreaterThan(3);
    vi.stubEnv("SWITCHYARD_SESSION_SECRET", "another-secret-than-before-000000");
    expect(await way("anthropic")).toMatchObject({ ready: false, problem: "Switchyard can't read this key anymore. Enter it again." });
  });

  it("asks nobody outside while private mode is on", async () => {
    putSecret("brain.anthropic", "sk-ant-api03-0123456789abcdef");
    changeSettings("brain", { private: true, url: "http://192.168.1.20:11434/v1" });
    await brainInfo();
    expect(lists.asked).toEqual([]);
  });

  it("says who would answer if private mode was switched", async () => {
    const otherwise = async (more: object) => { changeSettings("brain", more); return (await brainInfo()).otherwise; };
    expect(await otherwise({ id: "anthropic", model: opus.model, choices: { anthropic: opus } })).toBeNull();
    expect(await otherwise({ private: true })).toBe("Claude Opus 5.6 from Anthropic");
    expect(await otherwise({ private: false, choices: { anthropic: opus, local: granite } })).toBe("Granite 4 on this computer");
  });

  it("says who reads the questions", async () => {
    const reads = async (id: BrainId, chosen: Chosen, more = {}) => { changeSettings("brain", { id, model: chosen.model, choices: { [id]: chosen }, ...more }); return (await brainInfo()).leaves; };
    expect(await reads("anthropic", opus)).toBe("Your questions, and what is read to answer them, go to Anthropic.");
    expect(await reads("chatgpt", opus)).toBe("Your questions, and what is read to answer them, go to OpenAI.");
    expect(await reads("openrouter", opus)).toBe("Your questions, and what is read to answer them, go to OpenRouter, and from there to the company of the model.");
    expect(await reads("custom", opus, { url: "http://192.168.1.20:11434/v1" })).toBe("Your questions, and what is read to answer them, go to 192.168.1.20:11434. Whether they go on from there can't be seen from here.");
    expect(await reads("local", { ...granite, engine: "lmstudio" })).toBe("Your questions stay on your own computers.");
    expect(await currentAssistant()).toMatchObject({ brain: { label: "Granite 4 in LM Studio" }, privacy: { private: true, text: "Private · nothing leaves your own computers" } });
    await reads("local", granite);
    expect(await currentAssistant()).toMatchObject({ brain: { label: "Granite 4 on this computer" }, privacy: { private: true, text: "Private · nothing leaves this computer" } });
  });

  it("says what its helpers send to their makers, unless private mode is on", async () => {
    changeSettings("assistant", { coders: ["claude", "codex"] });
    changeSettings("brain", { id: "local", model: granite.model, choices: { local: granite } });
    expect((await brainInfo()).leaves).toBe("Your questions never leave this computer. What Claude Code works on goes to Anthropic. What Codex works on goes to OpenAI.");
    changeSettings("brain", { private: true });
    expect((await brainInfo()).leaves).toBe("Your questions never leave this computer.");
    changeSettings("assistant", { coders: [] });
  });
});
