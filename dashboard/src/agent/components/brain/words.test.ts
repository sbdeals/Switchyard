import { describe, expect, it } from "vitest";
import type { Job } from "@/agent/lib/core/types";
import type { BrainInfo, BrainOption, ModelOption } from "@/agent/lib/models/types";
import { DEFAULT_OPTIONS } from "@/agent/lib/models/options";
import { cents, compare, limitFrom, money, onDuty, wordsASecond, spent } from "./words";

const option = (id: BrainOption["id"], kind: BrainOption["kind"], more: Partial<BrainOption> = {}): BrainOption => ({ id, kind, name: id, line: "", ready: false, model: null, models: [], ...more });
const model = (id: string, more: Partial<ModelOption> = {}): ModelOption => ({ id, name: id, line: "", ...more });
const brain = (more: Partial<BrainInfo> = {}, ways: BrainOption[] = []): BrainInfo => ({
  state: { stage: "none", text: "No brain is chosen yet.", progress: null }, active: null, leaves: "", private: false, otherwise: null, monthlyLimit: null, month: { cost: 0, unpriced: 0, by: [] },
  engine: { kind: "own", name: "", needsProgram: false, gets: true, card: false, computer: "" }, signIn: { state: "out" }, ...more,
  ways: [
    option("local", "local", { models: [model("a", { fits: "well" }), model("b", { fits: "no" })] }), option("chatgpt", "plan"),
    option("openai", "key", { name: "OpenAI", models: [model("sol", { perQuestion: 0.0344, recommended: true }), model("luna", { perQuestion: 0.001 })] }),
    option("anthropic", "key", { name: "Anthropic", models: [model("opus", { perQuestion: 0.0688, recommended: true })] }), option("custom", "custom", { name: "Your own server" }),
  ].map((one) => ways.find(({ id }) => id === one.id) ?? one),
});
const [here, plan, key] = [0, 1, 2];

describe("money", () => {
  it("is said the way people say it", () => {
    expect([0.0001, 0.011, 0.0344, 0.1376, 1.2].map(cents)).toEqual(["less than a cent", "about a cent", "about 3 cents", "about 14 cents", "about $1.20"]);
    expect([0, 0.004, 1.239, 20].map(money)).toEqual(["nothing", "less than a cent", "$1.24", "$20.00"]);
  });
});

describe("a limit that somebody types", () => {
  it("may have a dollar sign, a word or a comma", () => {
    expect(["20", " 20 ", "$20", "$ 7.50", "10$", "15 dollars", "1 dollar", "7,50", "7,5"].map(limitFrom)).toEqual([20, 20, 20, 7.5, 10, 15, 1, 7.5, 7.5]);
  });

  it("is none only when nothing is there", () => {
    expect(["", "   "].map(limitFrom)).toEqual([null, null]);
    // Read as "no limit", all of these would take away the one that protects the owner.
    expect(["$", "ten", "1,000", "1.000", "1.000,50", "10 000", "-5", "1e9", "20 a month"].map(limitFrom)).toEqual(Array(9).fill(undefined));
  });
});

describe("how fast it writes", () => {
  it("is said in words, not in tokens", () => {
    expect([undefined, 0.8, 1.4, 13].map(wordsASecond)).toEqual([null, "less than one word a second", "about one word a second", "about 10 words a second"]);
  });
});

describe("the one that is chosen", () => {
  it("is only said to answer when it can", () => {
    expect((["ready", "reading", "answering", "waking", "failing", "memory", "gone", "refused"] as const).map(onDuty)).toEqual([
      "Answers now", "Answers now", "Answers now", "Waking up", "Didn’t answer just now", "Chosen, but it can’t answer", "Chosen, but it can’t answer", "Chosen, but it can’t answer",
    ]);
  });
});

describe("the three ways side by side", () => {
  it("say what each costs and who reads the questions", () => {
    expect(compare(brain()).map(({ way, pay, reads }) => [way, pay, reads])).toEqual([
      ["here", "Nothing", "Nobody else"],
      ["plan", "Nothing extra, unless you bought credits", "OpenAI"],
      ["key", "Mostly 3 to 7 cents a question", "The company you choose"],
    ]);
  });

  it("say what is true for the one that answers now", () => {
    const active = brain({ active: { id: "anthropic", label: "Opus from Anthropic", local: false, model: "opus", speaks: "anthropic", key: "opus", options: DEFAULT_OPTIONS } }, [option("anthropic", "key", { name: "Anthropic", ready: true, keyHint: "sk-a…cdef", model: "opus", models: [model("opus", { perQuestion: 0.0688 })] })]);
    expect(compare(active)[key]).toMatchObject({ pay: "About 7 cents a question", reads: "Anthropic", status: "Key for Anthropic" });
    const own = brain({ active: { id: "custom", label: "x on your own server", local: false, model: "x", speaks: "chat", key: "x", options: DEFAULT_OPTIONS } }, [option("custom", "custom", { ready: true, url: "http://192.168.1.20/v1", model: "x", models: [model("x", { perQuestion: null })] })]);
    expect(compare(own)[key]).toMatchObject({ pay: "Only what your server costs you", reads: "Your own server", status: "Your own server" });
    expect(compare(brain({ engine: { kind: "lmstudio", name: "LM Studio", needsProgram: false, gets: false, card: null, computer: "" } }))[here].reads).toBe("Nobody but your own computers");
  });

  it("shows the same kinds of work and reports actual local speed when measured", () => {
    const [local, plan] = compare(brain({ engine: { ...brain().engine, card: false } }));
    expect(local.good).toBe(plan.good);
    expect(local.speed).toBe("Depends on your model and hardware");
    expect(compare(brain({}, [option("local", "local", { model: "x", models: [model("x", { writes: 13 })] })]))[here].speed).toBe("about 10 words a second");
  });

  it("say how far each of them is", () => {
    const here_ = (more: Partial<BrainOption>, info: Partial<BrainInfo> = {}, job?: Partial<Job>) => compare(brain(info, [option("local", "local", more)]), job as Job)[here].status;
    expect(here_({ models: [model("a", { fits: "well" }), model("b", { fits: "tight" }), model("c", { fits: "no" })] })).toBe("2 models fit on this computer");
    expect(here_({ models: [model("a", { fits: "well" })] })).toBe("1 model fits on this computer");
    expect(here_({ models: [model("a", { fits: "no" })] })).toBe("None fits right now");
    expect(here_({ models: [model("a")] })).toBe("1 model to choose from");
    expect(here_({ models: [] })).toBe("No model is here yet");
    expect(here_({ ready: true, model: "a", models: [model("a", { name: "Granite 4", installed: true })] })).toBe("Granite 4 is here");
    expect(here_({}, { engine: { ...brain().engine, needsProgram: true } })).toBe("Needs one free program first");
    expect(here_({}, {}, { title: "LFM 3", progress: 0.431, state: "running" })).toBe("Getting LFM 3: 43%");
    expect(here_({}, {}, { title: "LFM 3", progress: 0.997, state: "running" })).toBe("Getting LFM 3: 99%");
    const signIn = (state: BrainInfo["signIn"]["state"], more = {}) => { const { status, tone } = compare(brain({ signIn: { state, ...more } }))[plan]; return [status, tone]; };
    expect([signIn("out"), signIn("waiting"), signIn("in", { plan: "Plus" }), signIn("in"), signIn("ended")]).toEqual([
      ["Not signed in", "plain"], ["Waiting for your code", "waits"], ["Signed in with Plus", "plain"], ["Signed in", "plain"], ["The sign-in has ended", "wrong"],
    ]);
    expect(compare(brain())[key].status).toBe("No key yet");
    expect(compare(brain({}, [option("openai", "key", { name: "OpenAI", keyHint: "a", ready: true }), option("anthropic", "key", { name: "Anthropic", keyHint: "b" })]))[key].status).toBe("Keys for OpenAI and Anthropic");
  });
});

describe("what a month cost", () => {
  it("never calls an unknown price nothing", () => {
    expect(spent({ cost: 0, unpriced: 0 })).toBe("nothing");
    expect(spent({ cost: 1.2, unpriced: 0 })).toBe("$1.20");
    expect(spent({ cost: 0, unpriced: 42 })).toBe("price unknown");
    expect(spent({ cost: 0.004, unpriced: 42 })).toBe("price unknown");
    expect(spent({ cost: 1.2, unpriced: 3 })).toBe("$1.20 and more");
  });
});
