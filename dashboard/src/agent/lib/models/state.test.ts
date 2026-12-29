import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { subscribe } from "../core/live";
import { changeSettings, DEFAULT_SETTINGS } from "../core/settings";
import { startJob } from "../core/jobs";
import { brainState, clearProblem, forgetState, howItIs, noteProblem, question, recentBrainProblem, tellState } from "./state";
import type { Chosen } from "./types";

const granite: Chosen = { model: "switchyard/granite4-tiny-h", name: "Granite 4", contextLength: 65_536, maxOutput: 4_096, vision: false, price: null, engine: "own", from: "granite4:tiny-h" };
const GRANITE = { name: "Granite 4", local: true };
const GPT = { name: "GPT-6.2 Sol", local: false };
const here = () => changeSettings("brain", { id: "local", model: granite.model, choices: { local: granite } });
const line = () => { const { stage, text } = brainState(); return `${stage}: ${text}`; };
const told: string[] = [];
let off = () => {};

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-26T10:00:00Z") });
  forgetState();
  changeSettings("brain", DEFAULT_SETTINGS.brain);
  told.length = 0;
  off = subscribe((event) => { if (event.type === "brain") told.push(event.state.text); });
});
afterEach(() => { off(); vi.useRealTimers(); });

describe("the line about the brain", () => {
  it("says that there is none", () => {
    expect(line()).toBe("none: No brain is chosen yet.");
    changeSettings("brain", { private: true });
    expect(line()).toBe("none: Private mode is on, and no model on this computer is ready.");
  });

  it("says how far a download is, when nothing else answers", async () => {
    let end = () => {};
    startJob({ kind: "model", subject: "granite4:tiny-h", title: "Granite 4" }, async ({ progress }) => { progress(0.434); await new Promise<void>((resolve) => { end = resolve; }); });
    await vi.advanceTimersByTimeAsync(1);
    expect(brainState()).toEqual({ stage: "getting", text: "Getting Granite 4 ready: 43%", progress: 0.434 });
    changeSettings("brain", { id: "openai", model: "gpt-6.2-sol" });
    expect(line()).toBe("ready: GPT-6.2 Sol from OpenAI is ready.");
    here();
    howItIs({ stage: "gone", text: "The model isn't here anymore. Get it again." });
    expect(line()).toBe("getting: Getting Granite 4 ready: 43%");
    end();
    await vi.advanceTimersByTimeAsync(1);
  });

  it("counts down while a model wakes up and reads", async () => {
    here();
    howItIs({ stage: "waking", doing: "is getting ready", until: Date.now() + 130_000 });
    expect(line()).toBe("waking: Granite 4 is getting ready: about 2 minutes left");
    await vi.advanceTimersByTimeAsync(100_000);
    expect(line()).toBe("waking: Granite 4 is getting ready: about 30 seconds left");
    expect(brainState().progress).toBeCloseTo(0.77, 1);
    expect(told.at(-1)).toBe("Granite 4 is getting ready: about 30 seconds left");
    // It takes longer than expected. Better no number than a wrong one.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(line()).toBe("waking: Granite 4 is getting ready: a moment longer");
    howItIs({ stage: "ready" });
    expect(line()).toBe("ready: Granite 4 on this computer is ready.");
    const count = told.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(told.length).toBe(count);
  });

  it("says when it reads a question and when it answers", () => {
    here();
    howItIs({ stage: "ready" });
    const one = question(GRANITE, () => {});
    one.reads(Date.now() + 40_000);
    expect(line()).toBe("reading: Granite 4 is reading: about 40 seconds left");
    one.answers();
    expect(line()).toBe("answering: Granite 4 is answering.");
    one.end();
    expect(line()).toBe("ready: Granite 4 on this computer is ready.");
  });

  it("says when it ran out of memory, and when what runs it isn't there", () => {
    here();
    howItIs({ stage: "memory", text: "Granite 4 ran out of memory." });
    expect(line()).toBe("memory: Granite 4 ran out of memory.");
    howItIs({ stage: "gone", text: "Ollama isn't running on this computer. Start it, and it goes on." });
    expect(line()).toBe("gone: Ollama isn't running on this computer. Start it, and it goes on.");
  });

  it("says why a company refuses, until it answers again or something else is chosen", () => {
    changeSettings("brain", { id: "openai", model: "gpt-6.2-sol" });
    noteProblem("OpenAI didn't accept this key.", Infinity);
    expect(line()).toBe("refused: OpenAI didn't accept this key.");
    clearProblem();
    expect(line()).toBe("ready: GPT-6.2 Sol from OpenAI is ready.");
    // Too much at once is over in a minute.
    noteProblem("That was too much at once for OpenAI. Try again in a minute.", 0);
    expect(line()).toBe("failing: That was too much at once for OpenAI. Try again in a minute.");
    expect(recentBrainProblem()).toBe("That was too much at once for OpenAI. Try again in a minute.");
    vi.advanceTimersByTime(100_000);
    expect(recentBrainProblem()).toBeNull();
    // Nothing happened, but every page hears that it is over.
    expect(told.at(-1)).toBe("GPT-6.2 Sol from OpenAI is ready.");
    // A limit that ends at a certain time.
    noteProblem("It is free again at 15:40.", Date.now() + 200_000);
    expect(line()).toBe("refused: It is free again at 15:40.");
    vi.advanceTimersByTime(200_000);
    expect(line()).toMatch(/^ready/);
  });

  it("doesn't say that it thinks while the engine asks a brain again and again that is broken", () => {
    changeSettings("brain", { id: "openai", model: "gpt-6.2-sol" });
    const first = question(GPT, () => {});
    expect(line()).toBe("answering: GPT-6.2 Sol is thinking.");
    noteProblem("OpenAI has a problem right now. Try again in a while.", 0);
    first.end();
    const second = question(GPT, () => {});
    expect(line()).toBe("failing: OpenAI has a problem right now. Try again in a while.");
    second.answers();
    expect(line()).toBe("answering: GPT-6.2 Sol is answering.");
    second.end();
    clearProblem();
    expect(line()).toBe("ready: GPT-6.2 Sol from OpenAI is ready.");
  });

  it("isn't called broken for a question that was only too long, or went to somebody else", () => {
    changeSettings("brain", { id: "openai", model: "gpt-6.2-sol" });
    noteProblem("This conversation has become too long. Start a new one.", null);
    expect(line()).toMatch(/^ready/);
    expect(recentBrainProblem()).toBe("This conversation has become too long. Start a new one.");
    // What lasts is still what the owner has to know.
    noteProblem("OpenAI didn't accept this key.", Infinity);
    noteProblem("There is no key for Anthropic yet.", null);
    expect(line()).toBe("refused: OpenAI didn't accept this key.");
  });

  it("doesn't mix up the questions of other programs with those to the chosen one", () => {
    changeSettings("brain", { id: "openai", model: "gpt-6.2-sol" });
    const other = question(GPT, () => {}, false);
    expect(line()).toBe("ready: GPT-6.2 Sol from OpenAI is ready.");
    other.end();
    question(GPT, () => {});
    expect(line()).toBe("answering: GPT-6.2 Sol is thinking.");
  });

  it("names the one that is still answering, also after another one was chosen", () => {
    changeSettings("brain", { id: "openai", model: "gpt-6.2-sol" });
    const one = question(GPT, () => {});
    one.answers();
    changeSettings("brain", { id: "anthropic", model: "claude-opus-5-6" });
    expect(line()).toBe("answering: GPT-6.2 Sol is answering.");
    one.end();
    expect(line()).toBe("ready: Claude Opus 5.6 from Anthropic is ready.");
  });

  it("is told once, not every time somebody looks", () => {
    here();
    howItIs({ stage: "ready" });
    tellState();
    tellState();
    expect(told).toEqual(["Granite 4 on this computer is ready."]);
  });
});
