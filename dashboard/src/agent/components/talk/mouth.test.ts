import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Milliseconds that this computer needs for half a second of speech. */
const computer = vi.hoisted(() => ({ needs: 100, requests: [] as string[], fails: "" }));
vi.mock("./voice-call", async (original) => ({
  ...(await original<object>()),
  voiceCall: async (_: string, body: string, signal: AbortSignal) => {
    computer.requests.push(JSON.parse(body).text);
    let left = JSON.parse(body).text.length;                         // one letter lasts half a second
    const read = async () => {
      if (computer.fails === "stream") throw new Error("private transport details");
      if (!left-- || computer.fails === "empty") return { done: true };
      await new Promise((next) => setTimeout(next, computer.needs));
      signal.throwIfAborted();
      return { done: false, value: new Uint8Array(computer.fails === "partial" ? 1 : 24_000) };
    };
    return { body: { getReader: () => ({ read }) } };
  },
}));

import { Mouth } from "./mouth";

/** When each piece of sound begins and ends, in seconds. */
let plan: [number, number][] = [];
let stops: number[] = [];
class Node {
  gain = { setTargetAtTime() {}, cancelScheduledValues() {} };
  constructor(_: unknown, private readonly options?: { buffer?: { duration: number } }) {}
  connect() {}
  disconnect() {}
  start(at: number) { plan.push([at, at + this.options!.buffer!.duration]); }
  stop(at: number) { stops.push(at); }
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
  stops = [];
  computer.needs = 100;
  computer.requests = [];
  computer.fails = "";
  vi.useFakeTimers({ now: 0 });
  for (const name of ["GainNode", "AnalyserNode", "AudioBufferSourceNode"]) vi.stubGlobal(name, Node);
  vi.stubGlobal("AudioContext", Loudspeaker);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("saying it", () => {
  it("groups a short pair already available, without waiting for or joining a later turn", async () => {
    const speaker = mouth();
    speaker.say(["Yes.", "It's on."]);
    speaker.say(["Now what?"]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(computer.requests).toEqual(["Yes. It's on.", "Now what?"]);
    expect(plan[0][0]).toBeLessThan(0.2);
    expect(breaks()).toEqual([]);
  });

  it.each(["empty", "partial", "stream"])("doesn't report playback for a failed synthesis stream (%s)", async (failure) => {
    computer.fails = failure;
    const begins = vi.fn(), ends = vi.fn();
    const speaker = new Mouth({ soon() {}, begins, ends });
    speaker.say(["A"]);
    await vi.advanceTimersByTimeAsync(500);
    expect(begins).not.toHaveBeenCalled();
    expect(ends).toHaveBeenCalledWith(expect.stringContaining("Speech synthesis failed."), "synthesis");
    expect(speaker.busy).toBe(false);
  });

  it("names a browser playback failure even if it can't open an audio context", async () => {
    vi.stubGlobal("AudioContext", class { constructor() { throw new Error("device error"); } });
    const ends = vi.fn();
    const speaker = new Mouth({ soon() {}, begins() {}, ends });
    speaker.unlock();
    speaker.say(["Hello."]);
    await vi.advanceTimersByTimeAsync(100);
    expect(ends).toHaveBeenCalledWith(expect.stringContaining("Audio playback failed."), "playback");
    expect(speaker.busy).toBe(false);
    expect(computer.requests).toHaveLength(0);
  });

  it("stops scheduled buffers as well as the request when interrupted", async () => {
    const ends = vi.fn();
    const speaker = new Mouth({ soon() {}, begins() {}, ends });
    speaker.say(["abcdefgh", "unwanted"]);
    await vi.advanceTimersByTimeAsync(450);
    speaker.hush();
    expect(stops).toHaveLength(4);
    expect(Math.max(...stops)).toBeLessThanOrEqual(0.471);
    speaker.say(["a"]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(computer.requests).toEqual(["abcdefgh", "a"]);
    expect(plan).toHaveLength(5);
    expect(ends).toHaveBeenCalledTimes(1);
  });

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
