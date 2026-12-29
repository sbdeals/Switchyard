import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Milliseconds that this computer needs for half a second of speech. */
const computer = vi.hoisted(() => ({ needs: 100 }));
vi.mock("./voice-call", () => ({
  voiceCall: async (_: string, body: string, signal: AbortSignal) => {
    let left = JSON.parse(body).text.length;                         // one letter lasts half a second
    const read = async () => {
      if (!left--) return { done: true };
      await new Promise((next) => setTimeout(next, computer.needs));
      signal.throwIfAborted();
      return { done: false, value: new Uint8Array(24_000) };
    };
    return { body: { getReader: () => ({ read }) } };
  },
}));

import { Mouth } from "./mouth";

/** When each piece of sound begins and ends, in seconds. */
let plan: [number, number][] = [];
class Node {
  gain = { setTargetAtTime() {}, cancelScheduledValues() {} };
  constructor(_: unknown, private readonly options?: { buffer?: { duration: number } }) {}
  connect() {}
  disconnect() {}
  start(at: number) { plan.push([at, at + this.options!.buffer!.duration]); }
}
class Loudspeaker {
  state = "running";
  get currentTime() { return Date.now() / 1000; }
  async resume() {}
  async suspend() {}
  createBuffer(_: number, length: number, rate: number) { return { duration: length / rate, copyToChannel() {} }; }
}

const breaks = () => plan.flatMap(([begins], i) => (i && begins - plan[i - 1][1] > 0.001 ? [i] : []));
const mouth = () => new Mouth({ soon() {}, begins() {}, ends() {} });

beforeEach(() => {
  plan = [];
  computer.needs = 100;
  vi.useFakeTimers({ now: 0 });
  for (const name of ["GainNode", "AnalyserNode", "AudioBufferSourceNode"]) vi.stubGlobal(name, Node);
  vi.stubGlobal("AudioContext", Loudspeaker);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("saying it", () => {
  it("begins with the first sound, long before the sentence is made", async () => {
    mouth().say(["abcdefgh"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(plan[0][0]).toBeLessThan(0.2);
    expect(plan).toHaveLength(8);
    expect(breaks()).toEqual([]);
  });

  it("breaks off once at most when the computer is too slow, and then waits for whole sentences", async () => {
    computer.needs = 800;
    mouth().say(["abcdefgh", "abcdefgh", "abcdefgh"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(plan).toHaveLength(24);
    expect(breaks()).toEqual([1, 8, 16]);                            // once inside of the first, then only between them
  });

  it("begins at once again as soon as the computer has time", async () => {
    computer.needs = 800;
    const it = mouth();
    it.say(["abcdefgh"]);
    await vi.advanceTimersByTimeAsync(20_000);
    computer.needs = 100;
    it.say(["abcdefgh", "abcdefgh"]);                                // the first one shows that it is fast
    await vi.advanceTimersByTimeAsync(20_000);
    plan = [];
    const now = Date.now() / 1000;
    it.say(["abcdefgh"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(plan[0][0] - now).toBeLessThan(0.2);
  });

  it("knows what it said just now, also when somebody interrupts it, and forgets it soon", async () => {
    const it = mouth();
    it.say(["abcdefgh"]);
    await vi.advanceTimersByTimeAsync(450);
    it.hush();
    expect(it.lately()).toBe("abcdefgh");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(it.lately()).toBe("");
    expect(plan.length).toBeLessThan(5);
  });
});
