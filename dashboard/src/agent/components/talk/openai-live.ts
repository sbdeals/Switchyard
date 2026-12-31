import { api, ApiProblem } from "@/agent/components/shell/api";
import type { LiveCall } from "./live-call";

const LOST = "The GPT-Live connection ended. Start another call to continue.";
const FAILED = "GPT-Live couldn't start the voice call. Try again.";
const PLAYBACK = "The browser couldn't play GPT-Live. Allow sound on this page and try again.";

/** The server exchanges a complete offer once. There is no later path for ICE candidates. */
async function exchange(peer: RTCPeerConnection, signal: AbortSignal) {
  const offer = await peer.createOffer();
  signal.throwIfAborted();
  await peer.setLocalDescription(offer);
  signal.throwIfAborted();
  if (peer.iceGatheringState !== "complete") {
    await new Promise<void>((resolve, reject) => {
      peer.addEventListener("icegatheringstatechange", () => {
        if (peer.iceGatheringState === "complete") resolve();
      }, { signal });
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }
  signal.throwIfAborted();
  const sdp = peer.localDescription?.sdp;
  if (!sdp) throw new Error(FAILED);
  const answer = await api<{ sdp: string }>("/api/agent/voice/live", { body: { provider: "openai", sdp }, signal });
  signal.throwIfAborted();
  if (typeof answer?.sdp !== "string" || !answer.sdp) throw new Error(FAILED);
  await peer.setRemoteDescription({ type: "answer", sdp: answer.sdp });
}

/** Use the actual audio levels for the rails. GPT-Live handles overlap and interruptions on the media tracks. */
function meter(peer: RTCPeerConnection, call: LiveCall, signal: AbortSignal, mic: MediaStreamTrack) {
  let speaking = false, last = 0;
  async function sample() {
    const stats = await peer.getStats().catch(() => null);
    if (signal.aborted || !stats) return;
    let heard = 0, said = 0;
    stats.forEach(item => {
      if (item.type === "media-source" && mic.enabled) heard = item.audioLevel ?? 0;
      if (item.type === "inbound-rtp") said = item.audioLevel ?? 0;
    });
    if (said > 0.006) last = Date.now();
    const talking = Date.now() - last < 250;
    if (talking !== speaking) {
      speaking = talking;
      call.show({ state: speaking ? "speaking" : "listening" });
    }
    call.level(Math.min(1, (speaking ? said : heard) * 10));
    if (!signal.aborted) timer = setTimeout(sample, 100);
  }
  let timer = setTimeout(sample, 100);
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
}

function eventType(data: unknown): string | undefined {
  if (typeof data !== "string" || data.length > 64 * 1024) return;
  try { return JSON.parse(data)?.type; } catch { return; }
}

/** Capture and playback have already stopped. Give OpenAI a moment to acknowledge session.close. */
function close(peer: RTCPeerConnection, channel?: RTCDataChannel, acknowledge = true) {
  if (!acknowledge || !channel || channel.readyState !== "open") {
    channel?.close();
    return peer.close();
  }
  const finish = () => {
    clearTimeout(timer);
    channel.onclose = channel.onmessage = channel.onerror = null;
    channel.close();
    peer.close();
  };
  const timer = setTimeout(finish, 2_000);
  channel.onclose = channel.onerror = finish;
  channel.onmessage = ({ data }) => { if (eventType(data) === "session.closed") finish(); };
  try { channel.send(JSON.stringify({ type: "session.close" })); } catch { finish(); }
}

/** The microphone goes directly to OpenAI. Only the connection offer and answer go through Switchyard. */
export async function startOpenAI(call: LiveCall): Promise<void> {
  call.signal.throwIfAborted();
  if (!navigator.mediaDevices?.getUserMedia || !globalThis.RTCPeerConnection) {
    throw new Error("Use a browser with WebRTC and open Switchyard over HTTPS or localhost.");
  }
  const life = new AbortController(), { signal } = life;
  const speaker = new Audio();
  const peer = new RTCPeerConnection();
  let channel: RTCDataChannel | undefined, microphone: MediaStream | undefined, remote: MediaStreamTrack | undefined;
  let muted = false, ready = false;

  return new Promise<void>((resolve, reject) => {
    let timer = setTimeout(() => call.show({ asks: true }), 1_000);
    function end(problem?: string, closed = false) {
      if (signal.aborted) return;
      life.abort();
      clearTimeout(timer);
      microphone?.getTracks().forEach(track => track.stop());
      remote?.stop();
      speaker.pause();
      speaker.srcObject = null;
      close(peer, channel, ready && !closed);
      if (!ready) reject(problem ? new Error(problem) : new DOMException("Call ended.", "AbortError"));
      else if (problem) call.fail(problem);
    }
    call.signal.addEventListener("abort", () => end(), { signal });
    call.onMute(next => {
      if (signal.aborted) return;
      muted = next;
      microphone?.getAudioTracks().forEach(track => { track.enabled = ready && !muted; });
      if (muted) call.level(0);
    });
    peer.addEventListener("connectionstatechange", () => {
      if (["failed", "closed", "disconnected"].includes(peer.connectionState)) end(LOST);
    }, { signal });
    peer.addEventListener("track", ({ track }) => {
      if (track.kind !== "audio" || remote) { track.stop(); return end(LOST); }
      remote = track;
      track.addEventListener("ended", () => end(LOST), { signal });
      speaker.srcObject = new MediaStream([track]);
      void speaker.play().catch(() => end(PLAYBACK));
    }, { signal });

    async function connect() {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false,
      });
      if (signal.aborted) return stream.getTracks().forEach(track => track.stop());
      microphone = stream;
      clearTimeout(timer);
      call.show({ asks: false });
      timer = setTimeout(() => end("GPT-Live took too long to connect. Try again."), 30_000);
      const [mic] = stream.getAudioTracks();
      if (!mic || mic.readyState === "ended") return end("The microphone is unavailable.");
      mic.enabled = false;
      mic.addEventListener("ended", () => end("The microphone was switched off or unplugged."), { signal });
      peer.addTrack(mic, stream);
      channel = peer.createDataChannel("oai-events");
      channel.addEventListener("close", () => end(LOST), { signal });
      channel.addEventListener("error", () => end(LOST), { signal });
      channel.addEventListener("message", ({ data }) => {
        const type = eventType(data);
        if (!type || type === "error" || type === "session.closed") return end(ready ? LOST : FAILED, type === "session.closed");
        if (type !== "session.started" || ready) return;
        // The HTTP request started it. Never send a second start command.
        ready = true;
        mic.enabled = !muted;
        clearTimeout(timer);
        meter(peer, call, signal, mic);
        call.show({ state: "listening" });
        resolve();
      }, { signal });
      await exchange(peer, signal);
    }
    void connect().catch(error => {
      if (!microphone) return end("Check that a microphone is connected and allow this page to use it.");
      end(error instanceof ApiProblem ? error.message : FAILED);
    });
  });
}
