import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startOpenAI } from "./openai-live";

class Track extends EventTarget {
  kind = "audio";
  enabled = true;
  stop = vi.fn();
}
class Stream {
  constructor(readonly tracks: Track[]) {}
  getTracks() { return this.tracks; }
  getAudioTracks() { return this.tracks; }
}
class Channel extends EventTarget {
  readyState = "connecting";
  send = vi.fn();
  close = vi.fn();
  onmessage?: (event: MessageEvent) => void;
  receive(type: string) {
    this.readyState = "open";
    const event = new MessageEvent("message", { data: JSON.stringify({ type, error: { message: "private details" } }) });
    this.dispatchEvent(event);
    this.onmessage?.(event);
  }
}
class Peer extends EventTarget {
  iceGatheringState = "complete";
  connectionState = "connecting";
  localDescription = { sdp: "complete offer" };
  events = new Channel();
  addTrack = vi.fn();
  createDataChannel = vi.fn(() => this.events);
  createOffer = vi.fn(async () => ({ type: "offer", sdp: "partial offer" }));
  setLocalDescription = vi.fn(async () => {});
  setRemoteDescription = vi.fn(async () => {});
  getStats = vi.fn(async () => [{ type: "media-source", audioLevel: 0.05 }, { type: "inbound-rtp", audioLevel: 0 }]);
  close = vi.fn();
  output(track: Track) { this.dispatchEvent(Object.assign(new Event("track"), { track })); }
}

function setup() {
  const peer = new Peer(), mic = new Track(), remote = new Track(), stream = new Stream([mic]);
  const speaker = { play: vi.fn(async () => {}), pause: vi.fn(), srcObject: null };
  const getUserMedia = vi.fn(async () => stream);
  const fetch = vi.fn(async () => Response.json({ sdp: "answer" }));
  vi.stubGlobal("RTCPeerConnection", function () { return peer; });
  vi.stubGlobal("Audio", function () { return speaker; });
  vi.stubGlobal("MediaStream", Stream);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("fetch", fetch);
  const stop = new AbortController();
  const call = {
    signal: stop.signal, show: vi.fn(), fail: vi.fn(), level: vi.fn(),
    onMute: vi.fn<(fn: (muted: boolean) => void) => void>(),
  };
  const mute = (value: boolean) => call.onMute.mock.calls[0][0](value);
  return { peer, mic, remote, stream, speaker, getUserMedia, fetch, call, stop, mute };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("GPT-Live in Talk", () => {
  it("exchanges the complete audio offer only once, waits for session.started and mutes the live track", async () => {
    const { peer, mic, remote, stream, speaker, getUserMedia, fetch, call, stop, mute } = setup();
    peer.iceGatheringState = "gathering";
    const started = startOpenAI(call);
    await vi.advanceTimersByTimeAsync(0);
    expect(getUserMedia).toHaveBeenCalledWith({ audio: expect.objectContaining({ echoCancellation: true }), video: false });
    expect(peer.addTrack).toHaveBeenCalledWith(mic, stream);
    expect(mic.enabled).toBe(false);
    expect(peer.createDataChannel).toHaveBeenCalledWith("oai-events");
    expect(fetch).not.toHaveBeenCalled();
    peer.iceGatheringState = "complete";
    peer.dispatchEvent(new Event("icegatheringstatechange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith("/api/agent/voice/live", expect.objectContaining({
      method: "POST", body: JSON.stringify({ provider: "openai", sdp: "complete offer" }),
    }));
    expect(peer.setRemoteDescription).toHaveBeenCalledWith({ type: "answer", sdp: "answer" });
    expect(call.show).not.toHaveBeenCalledWith({ state: "listening" });
    peer.output(remote);
    expect(speaker.play).toHaveBeenCalledOnce();
    expect(speaker.srcObject).toEqual(new Stream([remote]));
    mute(true);
    peer.events.receive("session.started");
    await started;
    expect(peer.events.send).not.toHaveBeenCalled();
    expect(call.show).toHaveBeenLastCalledWith({ state: "listening" });
    expect(mic.enabled).toBe(false);
    mute(false);
    expect(mic.enabled).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(call.level).toHaveBeenLastCalledWith(0.5);
    mute(true);
    expect(mic.enabled).toBe(false);
    expect(call.level).toHaveBeenLastCalledWith(0);
    peer.getStats.mockResolvedValueOnce([{ type: "inbound-rtp", audioLevel: 0.1 }]);
    await vi.advanceTimersByTimeAsync(100);
    expect(call.show).toHaveBeenLastCalledWith({ state: "speaking" });
    await vi.advanceTimersByTimeAsync(300);
    expect(call.show).toHaveBeenLastCalledWith({ state: "listening" });

    stop.abort();
    expect(mic.stop).toHaveBeenCalledOnce();
    expect(remote.stop).toHaveBeenCalledOnce();
    expect(speaker.pause).toHaveBeenCalledOnce();
    expect(speaker.srcObject).toBeNull();
    expect(peer.events.send).toHaveBeenCalledWith(JSON.stringify({ type: "session.close" }));
    peer.events.receive("session.closed");
    expect(peer.events.close).toHaveBeenCalledOnce();
    expect(peer.close).toHaveBeenCalledOnce();
    expect(call.fail).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases permission granted after hangup without requesting a session", async () => {
    const { peer, mic, stream, getUserMedia, fetch, call, stop } = setup();
    const permission = Promise.withResolvers<Stream>();
    getUserMedia.mockReturnValue(permission.promise);
    const started = startOpenAI(call);
    stop.abort();
    await expect(started).rejects.toMatchObject({ name: "AbortError" });
    permission.resolve(stream);
    await vi.advanceTimersByTimeAsync(0);
    expect(mic.stop).toHaveBeenCalledOnce();
    expect(peer.close).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(call.fail).not.toHaveBeenCalled();
  });

  it("ignores late signaling after cancellation", async () => {
    const { peer, fetch, call, stop } = setup();
    const reply = Promise.withResolvers<Response>();
    fetch.mockReturnValue(reply.promise);
    const started = startOpenAI(call);
    await vi.advanceTimersByTimeAsync(0);
    stop.abort();
    reply.resolve(Response.json({ sdp: "late" }));
    await expect(started).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);
    expect(peer.setRemoteDescription).not.toHaveBeenCalled();
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it("rejects setup failures with a safe message and no retry", async () => {
    const { peer, mic, fetch, call } = setup();
    peer.setRemoteDescription.mockRejectedValue(new Error("private details"));
    await expect(startOpenAI(call)).rejects.toThrow("GPT-Live couldn't start");
    expect(fetch).toHaveBeenCalledOnce();
    expect(peer.close).toHaveBeenCalledOnce();
    expect(mic.stop).toHaveBeenCalledOnce();
    expect(call.fail).not.toHaveBeenCalled();
  });

  it("times out a stalled handshake", async () => {
    const { mic, peer, call } = setup();
    const failed = expect(startOpenAI(call)).rejects.toThrow("too long");
    await vi.advanceTimersByTimeAsync(30_000);
    await failed;
    expect(mic.stop).toHaveBeenCalledOnce();
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it.each(["session.closed", "error", "playback", "microphone", "connection"])("ends a running call on %s", async reason => {
    const { mic, remote, peer, call, speaker } = setup();
    const started = startOpenAI(call);
    await vi.advanceTimersByTimeAsync(0);
    peer.events.receive("session.started");
    await started;
    if (reason === "playback") {
      speaker.play.mockRejectedValue(new Error("private details"));
      peer.output(remote);
    } else if (reason === "microphone") {
      mic.dispatchEvent(new Event("ended"));
    } else if (reason === "connection") {
      peer.connectionState = "failed";
      peer.dispatchEvent(new Event("connectionstatechange"));
    } else peer.events.receive(reason);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(call.fail).toHaveBeenCalledOnce();
    expect(call.fail).toHaveBeenCalledWith(expect.not.stringContaining("private details"));
    expect(mic.stop).toHaveBeenCalledOnce();
    expect(peer.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
