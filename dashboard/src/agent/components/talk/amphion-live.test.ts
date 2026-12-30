import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startAmphion } from "./amphion-live";
import type { Ear, Sound } from "./ear";

const audio = vi.hoisted(() => ({
  openEar: vi.fn<(hears: (sound: Sound) => void, lost: (problem: string) => void) => Promise<Ear>>(),
  stop: vi.fn(), close: vi.fn(), clear: vi.fn(), play: vi.fn(), rate: 0,
  finish: () => {},
}));
vi.mock("./ear", () => ({ openEar: audio.openEar }));
vi.mock("./live-pcm", () => ({
  LivePcm: class {
    playing = false;
    constructor(rate: number, private readonly change: (playing: boolean) => void) {
      audio.rate = rate;
      audio.finish = () => { this.playing = false; change(false); };
    }
    async open() {}
    level() { return 0.3; }
    play(bytes: Uint8Array) { this.playing = true; audio.play(bytes); this.change(true); }
    clear() { audio.clear(); audio.finish(); }
    close = audio.close;
  },
}));

class Socket {
  static OPEN = 1;
  static connections: Socket[] = [];
  binaryType = "blob";
  readyState = 1;
  bufferedAmount = 0;
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;
  onmessage?: (event: { data: unknown }) => void;
  send = vi.fn();
  close = vi.fn();
  constructor(readonly url: string) { Socket.connections.push(this); }
  event(data: unknown) { this.onmessage?.({ data: data instanceof ArrayBuffer ? data : JSON.stringify(data) }); }
}

const ready = { type: "session.ready", mode: "qa", input_sample_rate: 16_000, output_sample_rate: 48_000 };
const samples = new Int16Array([2, 9, -10]);
function start() {
  const controller = new AbortController();
  let mute!: (muted: boolean) => void;
  const call = {
    signal: controller.signal, fail: vi.fn(), show: vi.fn(), level: vi.fn(),
    onMute: (fn: typeof mute) => { mute = fn; },
  };
  const started = startAmphion(call);
  return { call, started, stop: () => controller.abort(), mute: (value: boolean) => mute(value) };
}
async function connect() {
  const session = start();
  await vi.advanceTimersByTimeAsync(0);
  const [socket] = Socket.connections;
  socket.onopen!();
  return { ...session, socket };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  audio.openEar.mockResolvedValue({ close: audio.stop });
  Socket.connections = [];
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("location", new URL("http://127.0.0.1:3001/agent"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("AmphionLive on the owner's Mac", () => {
  it.each(["https://localhost.example.org", "https://127.0.0.1@example.org", "http://127.0.0.2:3001", "file:///"])(
    "refuses %s before connecting or asking for microphone access", async (url) => {
      vi.stubGlobal("location", new URL(url));
      await expect(start().started).rejects.toThrow(/local Switchyard/);
      expect(Socket.connections).toHaveLength(0);
      expect(audio.openEar).not.toHaveBeenCalled();
    },
  );

  it.each(["localhost", "[::1]"])("uses a separate IPv4 endpoint for %s", async (host) => {
    vi.stubGlobal("location", new URL("http://" + host + ":3001"));
    const { socket, started, stop } = await connect();
    expect(socket.url).toBe("ws://127.0.0.1:8080/ws/amphionlive");
    stop();
    await started;
    expect(audio.openEar).not.toHaveBeenCalled();
  });

  it("only opens the mic after the Q&A handshake and clocks muted speech with zero samples", async () => {
    const { socket, started, call, mute, stop } = await connect();
    expect(socket.url).toBe("ws://127.0.0.2:8080/ws/amphionlive");
    expect(socket.binaryType).toBe("arraybuffer");
    expect(JSON.parse(socket.send.mock.calls[0][0])).toEqual({ type: "session.start", mode: "qa", playback_feedback: true });
    expect(audio.openEar).not.toHaveBeenCalled();
    socket.event(ready);
    await started;
    expect(audio.rate).toBe(48_000);
    expect(call.show).toHaveBeenCalledWith(expect.objectContaining({ state: "listening" }));
    const [hears] = audio.openEar.mock.calls[0];
    for (const value of [false, true, false]) {
      mute(value);
      hears({ samples, loud: 0.08 });
      expect(socket.send).toHaveBeenLastCalledWith(value ? new Int16Array(3) : samples);
    }
    expect(samples[0]).toBe(2);
    stop();
    hears({ samples, loud: 0.08 });
    expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "session.end" }));
    expect(socket.close).toHaveBeenCalledOnce();
    expect(audio.stop).toHaveBeenCalledOnce();
    expect(audio.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drops stale speech on yield and acknowledges only the next drained reply", async () => {
    const { socket, started, call, stop } = await connect();
    socket.event(ready);
    await started;
    socket.event({ type: "reply.started" });
    expect(call.show).toHaveBeenLastCalledWith({ state: "understanding" });
    socket.event(samples.buffer);
    expect(call.show).toHaveBeenLastCalledWith({ state: "speaking" });
    expect(audio.play).toHaveBeenCalledWith(new Uint8Array(samples.buffer));
    socket.event({ type: "audio.end", id: "1" });
    socket.event({ type: "yield" });
    socket.event(samples.buffer);
    expect(audio.clear).toHaveBeenCalledOnce();
    expect(audio.play).toHaveBeenCalledOnce();
    expect(call.show).toHaveBeenLastCalledWith({ state: "listening" });
    socket.event({ type: "reply.started" });
    socket.event(samples.buffer);
    socket.event({ type: "audio.end", id: "2" });
    expect(socket.send).toHaveBeenCalledTimes(1);
    audio.finish();
    expect(socket.send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(socket.send.mock.calls[1][0])).toEqual({ type: "playback.drained", id: "2" });
    stop();
  });

  it.each([{ mode: "delegation" }, { input_sample_rate: 24_000 }, { output_sample_rate: 16_000 }])(
    "rejects an incompatible server before capture, %o", async (change) => {
      const { socket, started } = await connect();
      socket.event({ ...ready, ...change });
      await expect(started).rejects.toThrow(/Q&A/);
      expect(audio.openEar).not.toHaveBeenCalled();
      expect(socket.close).toHaveBeenCalledOnce();
    },
  );

  it("closes a late permission grant without transmitting or restarting the call", async () => {
    let grant!: (ear: Ear) => void;
    audio.openEar.mockReturnValueOnce(new Promise((resolve) => { grant = resolve; }));
    const { socket, call, started, stop } = await connect();
    socket.event(ready);
    stop();
    await started;
    grant({ close: audio.stop });
    await vi.advanceTimersByTimeAsync(0);
    expect(audio.stop).toHaveBeenCalledOnce();
    expect(call.show).not.toHaveBeenCalled();
    expect(call.fail).not.toHaveBeenCalled();
    expect(socket.send).toHaveBeenCalledTimes(2);
  });

  it("reports the single-call limit without capturing audio", async () => {
    const { socket, started } = await connect();
    socket.event({ type: "error", message: "another session is running" });
    await expect(started).rejects.toThrow(/already in a call/);
    expect(audio.openEar).not.toHaveBeenCalled();
  });

  it("releases the only server slot if microphone permission is denied", async () => {
    audio.openEar.mockRejectedValueOnce(new Error("Microphone denied."));
    const { socket, started } = await connect();
    socket.event(ready);
    await expect(started).rejects.toThrow(/Microphone denied/);
    expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "session.end" }));
    expect(socket.close).toHaveBeenCalledOnce();
    expect(audio.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["tool", "disconnect", "timeout", "backlog"])("closes on %s without reconnect or replay", async (problem) => {
    const { socket, call, started } = await connect();
    socket.event(ready);
    await started;
    if (problem === "tool") socket.event({ type: "tool_call", name: "delegate", text: "private" });
    if (problem === "disconnect") socket.onclose!({ code: 1006 });
    if (problem === "timeout") await vi.advanceTimersByTimeAsync(30_000);
    if (problem === "backlog") {
      socket.bufferedAmount = 40_000;
      audio.openEar.mock.calls[0][0]({ samples, loud: 0.08 });
    }
    expect(call.fail).toHaveBeenCalledOnce();
    expect(call.fail.mock.calls[0][0]).not.toContain("private");
    expect(audio.stop).toHaveBeenCalledOnce();
    expect(audio.close).toHaveBeenCalledOnce();
    expect(Socket.connections).toHaveLength(1);
    expect(socket.send).toHaveBeenCalledTimes(2);
  });
});
