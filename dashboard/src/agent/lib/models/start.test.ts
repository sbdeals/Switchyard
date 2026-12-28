import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({ log: [] as string[], broken: "" }));
vi.mock("server-only", () => ({}));
vi.mock("./box", () => ({ removeKeeper: async () => { seen.log.push("remove keeper"); if (seen.broken) throw new Error(seen.broken); } }));
vi.mock("./local", () => ({ follow: async () => { seen.log.push("follow"); }, forgetWords: () => { seen.log.push("forget words"); } }));
vi.mock("./plan", () => ({ keepSignedIn: async () => { seen.log.push("keep signed in"); if (seen.broken) throw new Error(seen.broken); } }));
import { publish, subscribe } from "../core/live";
import { startJob } from "../core/jobs";
import { changeSettings, DEFAULT_SETTINGS } from "../core/settings";
import type { LiveEvent } from "../core/types";
import { startModels, stopModels } from "./start";
import { brainState, forgetState } from "./state";

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(seen, { log: [], broken: "" });
  changeSettings("brain", { ...DEFAULT_SETTINGS.brain, choices: { local: undefined } });
  forgetState();
});
afterEach(() => { stopModels(); vi.useRealTimers(); });

describe("while nobody is looking", () => {
  it("wakes the brain after a start, and doesn't say that it is ready before that is known", async () => {
    changeSettings("brain", { id: "local", model: "m", choices: { local: { model: "m", name: "Granite 4", contextLength: 65_536, maxOutput: 4_096, vision: false, price: null } } });
    startModels();
    expect(brainState()).toMatchObject({ stage: "waking", text: "Granite 4 is waking up." });
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.log.toSorted()).toEqual(["follow", "keep signed in", "remove keeper"]);
    // A second call, as from another copy of this module, starts nothing twice.
    startModels();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.log).toHaveLength(3);
  });

  it("goes on when something of it can't be done", async () => {
    const said = vi.spyOn(console, "warn").mockImplementation(() => {});
    seen.broken = "Docker doesn't answer";
    startModels();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(seen.log.filter((one) => one === "follow")).toHaveLength(2);
    expect(said.mock.calls).toEqual([["[brain]", seen.broken], ["[brain]", seen.broken]]);
    said.mockRestore();
  });

  it("looks again and again", async () => {
    startModels();
    await vi.advanceTimersByTimeAsync(21_000);
    expect(seen.log.filter((one) => one === "follow")).toHaveLength(3);
  });

  it("reads again what has changed in its instructions", async () => {
    startModels();
    await vi.advanceTimersByTimeAsync(0);
    seen.log = [];
    publish({ type: "settings", area: "memory" });
    publish({ type: "settings", area: "assistant" });
    publish({ type: "settings", area: "voice" });
    expect(seen.log).toEqual(["forget words", "forget words"]);
  });

  it("tells every page how far a model has come", async () => {
    startModels();
    const told: string[] = [];
    const end = subscribe((event: LiveEvent) => { if (event.type === "brain") told.push(event.state.text); });
    startJob({ kind: "model", subject: "granite4:tiny-h", title: "Granite 4" }, async ({ progress }) => { progress(0.43, "1.2 of 4.2 GB"); await new Promise((resolve) => setTimeout(resolve, 1_000)); });
    await vi.advanceTimersByTimeAsync(2_000);
    end();
    expect(told).toEqual(["Getting Granite 4 ready.", "Getting Granite 4 ready: 43%", "No brain is chosen yet."]);
  });
});
