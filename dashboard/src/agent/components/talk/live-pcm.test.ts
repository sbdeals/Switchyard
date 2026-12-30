import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LivePcm } from "./live-pcm";

class Source {
  buffer!: { wave: Float32Array };
  onended: (() => void) | null = null;
  connect() {}
  disconnect = vi.fn();
  start = vi.fn();
  stop = vi.fn();
}

class Context {
  state = "running";
  currentTime = 0;
  nodes: Source[] = [];
  close = vi.fn(async () => {});
  resume = vi.fn(async () => {});
  meter = { connect() {}, disconnect: vi.fn(), getFloatTimeDomainData(wave: Float32Array) { wave.fill(0.125); } };
  createAnalyser() { return this.meter; }
  createBuffer(_: number, length: number, rate: number) {
    const wave = new Float32Array(length);
    return { duration: length / rate, wave, getChannelData: () => wave };
  }
  createBufferSource() {
    const node = new Source();
    this.nodes.push(node);
    return node;
  }
}

let ctx: Context;
const change = vi.fn();
beforeEach(() => {
  change.mockClear();
  vi.useFakeTimers();
  ctx = new Context();
  vi.stubGlobal("AudioContext", class { constructor() { return ctx; } });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("Live speech playback", () => {
  it.each([24_000, 48_000])("decodes little-endian PCM at %i Hz and drains only after all scheduled sound ends", async (rate) => {
    const audio = new LivePcm(rate, change);
    await audio.open();
    audio.play(new Uint8Array(rate));
    audio.play(new Uint8Array([9, 0, 128, 0, 64]).subarray(1));
    const [a, b] = ctx.nodes;
    expect(Array.from(b.buffer.wave)).toEqual([-1, 0.5]);
    expect(b.start.mock.calls[0][0] - a.start.mock.calls[0][0]).toBeCloseTo(0.5);
    expect(audio.level()).toBeCloseTo(0.75);
    a.onended!();
    expect(audio.playing).toBe(true);
    expect(change.mock.calls).toEqual([[true]]);
    b.onended!();
    expect(change.mock.calls).toEqual([[true], [false]]);
    expect(audio.playing).toBe(false);
    expect(audio.level()).toBe(0);
    audio.close();
  });

  it("stops queued audio on interruption, ignores a late end event and starts a new answer immediately", async () => {
    const audio = new LivePcm(24_000, change);
    await audio.open();
    audio.play(new Uint8Array(48_000));
    audio.play(new Uint8Array(48_000));
    const staleEnd = ctx.nodes[0].onended!;
    ctx.currentTime = 0.1;
    audio.clear();
    audio.play(new Uint8Array(48_000));
    staleEnd();
    expect(ctx.nodes[2].start.mock.calls[0][0]).toBeLessThan(0.2);
    expect(change.mock.calls).toEqual([[true], [false], [true]]);
    audio.close();
    audio.close();
    audio.play(new Uint8Array(48_000));
    expect(ctx.nodes).toHaveLength(3);
    for (const node of ctx.nodes) {
      expect(node.stop).toHaveBeenCalledTimes(1);
      expect(node.disconnect).toHaveBeenCalled();
      expect(node.onended).toBeNull();
    }
    expect(ctx.close).toHaveBeenCalledTimes(1);
    expect(ctx.meter.disconnect).toHaveBeenCalledTimes(1);
  });

  it("rejects partial samples and excessive queued speech before creating another source", async () => {
    const audio = new LivePcm(24_000, change);
    await audio.open();
    expect(() => audio.play(new Uint8Array(3))).toThrow();
    audio.play(new Uint8Array(48_000 * 20));
    expect(() => audio.play(new Uint8Array(48_000 * 20))).toThrow();
    expect(ctx.nodes).toHaveLength(1);
    audio.close();
  });

  it.each(["blocked", "closed"])("releases a %s loudspeaker while the browser is still starting it", async (way) => {
    ctx.resume.mockImplementation(() => new Promise(() => {}));
    const audio = new LivePcm(24_000, change);
    const stopped = expect(audio.open()).rejects.toThrow("play sound");
    if (way === "closed") audio.close();
    else await vi.advanceTimersByTimeAsync(2_100);
    await stopped;
    expect(ctx.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
