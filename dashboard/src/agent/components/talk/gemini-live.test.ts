import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Ear, Sound } from "./ear";
import { startGemini } from "./gemini-live";

const audio = vi.hoisted(() => ({
  open: vi.fn(async () => {}), close: vi.fn(), play: vi.fn(), clear: vi.fn(), closeMic: vi.fn(),
  openEar: vi.fn<typeof import("./ear").openEar>(),
}));
vi.mock("./ear", () => ({ openEar: audio.openEar }));
vi.mock("./live-pcm", () => ({
  LivePcm: class {
    constructor(public rate: number, public change: (playing: boolean) => void) {}
    open = audio.open;
    close = audio.close;
    playing = false;
    level() { return 0.25; }
    play(bytes: Uint8Array) { audio.play(this.rate, bytes); this.playing = true; this.change(true); }
    clear() { audio.clear(); this.playing = false; this.change(false); }
  },
}));

const model = "models/gemini-live-1", token = "auth_tokens/single-use";
const post = vi.fn<typeof fetch>();
class Socket {
  static current: Socket;
  static OPEN = 1;
  readyState = 1;
  binaryType = "";
  bufferedAmount = 0;
  onopen!: () => void;
  onmessage!: (e: { data: unknown }) => void;
  onclose!: (event: { reason: string }) => void;
  sent: unknown[] = [];
  close = vi.fn();
  constructor(public url: string) { Socket.current = this; }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  receive(event: object) { this.onmessage({ data: JSON.stringify(event) }); }
}

const sound: Sound = { loud: 0.04, samples: Int16Array.of(-32768, 1) };
const pcm = { inlineData: { mimeType: "audio/pcm;rate=24000", data: "AIABAA==" } };
let stop: AbortController;
const fail = vi.fn(), show = vi.fn(), level = vi.fn();
let mute: (next: boolean) => void;
const start = () => startGemini({ signal: stop.signal, fail, show, level, onMute(fn) { mute = fn; } });
const speak = () => audio.openEar.mock.calls[0][0](sound);
async function connected() {
  const pending = start();
  await vi.advanceTimersByTimeAsync(0);
  const socket = Socket.current;
  socket.onopen();
  socket.receive({ setupComplete: {} });
  await pending;
  return socket;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  stop = new AbortController();
  audio.openEar.mockResolvedValue({ close: audio.closeMic });
  vi.stubGlobal("fetch", post.mockImplementation(async () => Response.json({ token, model })));
  vi.stubGlobal("WebSocket", Socket);
});
afterEach(() => {
  stop.abort();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Gemini Live", () => {
  it("opens a constrained, audio-only socket and sends no microphone audio before setup or while muted", async () => {
    const pending = start();
    await vi.advanceTimersByTimeAsync(0);
    const socket = Socket.current;
    expect(post).toHaveBeenCalledWith("/api/agent/voice/live", expect.objectContaining({
      method: "POST", body: '{"provider":"google"}', cache: "no-store",
    }));
    expect(socket.url).toBe("wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=auth_tokens%2Fsingle-use");
    expect(socket.binaryType).toBe("arraybuffer");
    socket.onopen();
    speak();
    expect(socket.sent).toEqual([{ setup: { model, generationConfig: { responseModalities: ["AUDIO"] } } }]);
    socket.receive({ setupComplete: {} });
    await pending;
    speak();
    mute(true);
    speak();
    mute(false);
    speak();
    const frame = { realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: "AIABAA==" } } };
    expect(socket.sent.slice(1)).toEqual([frame, { realtimeInput: { audioStreamEnd: true } }, frame]);
    expect(show).toHaveBeenLastCalledWith({ state: "listening", asks: false });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("plays every PCM part in binary JSON frames, cuts queued audio and ignores late callbacks after hangup", async () => {
    const socket = await connected();
    socket.receive({ voiceActivity: { type: "ACTIVITY_END" } });
    expect(show).toHaveBeenLastCalledWith({ state: "understanding" });
    const event = { serverContent: { modelTurn: { parts: [pcm, { text: "ignored" }, pcm] } } };
    const data = new TextEncoder().encode(JSON.stringify(event)).buffer;
    socket.onmessage({ data });
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(audio.play).toHaveBeenCalledWith(24_000, Uint8Array.of(0, 128, 1, 0));
    expect(show).toHaveBeenLastCalledWith({ state: "speaking" });
    socket.receive({ serverContent: { interrupted: true, modelTurn: { parts: [pcm] } } });
    expect(audio.clear).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenLastCalledWith({ state: "listening" });
    const late = socket.onmessage;
    stop.abort();
    late({ data });
    speak();
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(socket.sent).toHaveLength(1);
    expect(audio.closeMic).toHaveBeenCalledTimes(1);
    expect(audio.close).toHaveBeenCalledTimes(1);
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(fail).not.toHaveBeenCalled();
  });

  it("discards a microphone granted after hangup and never asks for a token", async () => {
    let grant!: (mic: Ear) => void;
    audio.openEar.mockImplementationOnce(() => new Promise((resolve) => { grant = resolve; }));
    const pending = start();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(show).toHaveBeenCalledWith({ asks: true });
    stop.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    grant({ close: audio.closeMic });
    await vi.advanceTimersByTimeAsync(0);
    expect(audio.closeMic).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
    expect(audio.close).toHaveBeenCalledTimes(1);
  });

  it("rejects a permanent key before constructing a socket", async () => {
    post.mockResolvedValueOnce(Response.json({ model, token: "permanent-key" }));
    const construct = vi.fn();
    vi.stubGlobal("WebSocket", construct);
    await expect(start()).rejects.toThrow("Gemini Live");
    expect(construct).not.toHaveBeenCalled();
    expect(audio.closeMic).toHaveBeenCalledTimes(1);
  });

  it("rejects startup when the handshake stalls and never leaves the mic open", async () => {
    const rejected = expect(start()).rejects.toThrow("too long");
    await vi.advanceTimersByTimeAsync(26_000);
    await rejected;
    expect(Socket.current.close).toHaveBeenCalledTimes(1);
    expect(audio.closeMic).toHaveBeenCalledTimes(1);
    expect(fail).not.toHaveBeenCalled();
  });

  it.each(["close", "audio", "tool", "network", "mic"])("ends once on %s failure without revealing provider text", async (failure) => {
    const socket = await connected();
    const close = socket.onclose;
    if (failure === "audio") socket.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: token, mimeType: "text/plain" } }] } } });
    if (failure === "tool") socket.receive({ toolCall: { name: token } });
    if (failure === "network") { socket.bufferedAmount = 1_000_000; speak(); }
    if (failure === "mic") audio.openEar.mock.calls[0][1]("Microphone disconnected.");
    close({ reason: token });
    expect(fail).toHaveBeenCalledTimes(1);
    expect(fail.mock.calls[0][0]).not.toContain(token);
    expect(audio.closeMic).toHaveBeenCalledTimes(1);
    expect(audio.close).toHaveBeenCalledTimes(1);
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(1);
    expect(socket.sent).toHaveLength(1);
  });
});
