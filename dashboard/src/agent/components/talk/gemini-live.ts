import { api, problemText } from "@/agent/components/shell/api";
import { openEar, type Ear, type Sound } from "./ear";
import type { LiveCall } from "./live-call";
import { LivePcm } from "./live-pcm";

const LIVE = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
const LOST = "The Gemini Live connection ended. Start another call to continue.";
const UNREADABLE = "Gemini Live sent an unreadable reply. Start another call.";

/** Force binary frames to ArrayBuffer so an interruption cannot overtake an earlier, still decoding Blob. */
function message(data: string | ArrayBuffer) {
  if ((typeof data === "string" ? data.length : data.byteLength) > 1_048_576) throw new Error(UNREADABLE);
  return JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
}

/** Google hears only the live microphone. No history, transcriptions or tools cross this connection. */
export async function startGemini(call: LiveCall): Promise<void> {
  const { signal } = call;
  signal.throwIfAborted();
  const request = new AbortController();
  let socket: WebSocket | undefined, ear: Ear | undefined;
  let ready = false, muted = false, working = false;
  const output = new LivePcm(24_000, (playing) => {
    call.show({ state: playing ? "speaking" : working ? "understanding" : "listening" });
  });

  return new Promise<void>((resolve, reject) => {
    let timer = setTimeout(() => call.show({ asks: true }), 1_000);
    const abort = () => end();
    function end(problem?: string) {
      if (request.signal.aborted) return;
      request.abort();
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      ear?.close();
      output.close();
      if (socket) {
        socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
        socket.close(1000);
      }
      if (!ready) reject(problem ? new Error(problem) : new DOMException("Call ended.", "AbortError"));
      else if (problem) call.fail(problem);
    }
    signal.addEventListener("abort", abort, { once: true });

    function send(body: object) {
      if (request.signal.aborted) return;
      if (!socket || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 128 * 1024) return end(LOST);
      try { socket.send(JSON.stringify(body)); } catch { end(LOST); }
    }

    call.onMute((next) => {
      if (request.signal.aborted || next === muted) return;
      muted = next;
      if (muted && ready) {
        call.level(0);
        send({ realtimeInput: { audioStreamEnd: true } });
      }
    });
    function hear({ loud, samples }: Sound) {
      if (!ready || request.signal.aborted) return;
      call.level(output.playing ? output.level() : muted ? 0 : Math.min(1, loud * 12));
      if (muted) return;
      const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
      send({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: btoa(String.fromCharCode(...bytes)) } } });
    }

    function receive({ data }: MessageEvent) {
      if (request.signal.aborted) return;
      try {
        const event = message(data);
        if (event.error || event.toolCall) return end(LOST);
        if (!ready) {
          if (!event.setupComplete) return end(UNREADABLE);
          clearTimeout(timer);
          ready = true;
          call.show({ state: "listening", asks: false });
          return resolve();
        }
        const content = event.serverContent;
        if (content?.interrupted || event.voiceActivity?.type === "ACTIVITY_START") {
          working = false;
          if (output.playing) output.clear();
          else call.show({ state: "listening" });
          return;
        }
        if (event.voiceActivity?.type === "ACTIVITY_END" || content?.turnComplete || content?.waitingForInput) {
          working = event.voiceActivity?.type === "ACTIVITY_END" || content?.interactionStatus === "IN_PROGRESS";
          if (!output.playing) call.show({ state: working ? "understanding" : "listening" });
        }
        for (const part of content?.modelTurn?.parts ?? []) {
          const audio = part.inlineData;
          if (!audio) continue;
          if (!/^audio\/pcm(?:;\s*rate=24000)?$/i.test(audio.mimeType) || typeof audio.data !== "string") return end(UNREADABLE);
          output.play(Uint8Array.from(atob(audio.data), (c) => c.charCodeAt(0)));
        }
      } catch { end(UNREADABLE); }
    }

    async function connect() {
      await output.open();
      if (request.signal.aborted) return;
      ear = await openEar(hear, end);
      if (request.signal.aborted) return ear.close();
      clearTimeout(timer);
      call.show({ asks: false });
      timer = setTimeout(() => end("Gemini Live took too long to connect. Start another call."), 25_000);
      const credentials = await api<{ token: string; model: string }>("/api/agent/voice/live", {
        body: { provider: "google" }, signal: request.signal,
      });
      if (request.signal.aborted) return;
      if (typeof credentials?.token !== "string" || !/^auth_tokens\/\S+$/.test(credentials.token) ||
          typeof credentials.model !== "string" || !/^models\/gemini-[\w.-]+$/.test(credentials.model)) return end(LOST);
      const { token, model } = credentials;
      // Only the one-use token may appear in this URL. Don't surface URL-bearing browser errors.
      try {
        socket = new WebSocket(`${LIVE}?access_token=${encodeURIComponent(token)}`);
        socket.binaryType = "arraybuffer";
        socket.onopen = () => send({ setup: { model, generationConfig: { responseModalities: ["AUDIO"] } } });
        socket.onmessage = receive;
        socket.onerror = socket.onclose = () => end(LOST);
      } catch { end(LOST); }
    }
    void connect().catch((error) => end(problemText(error)));
  });
}
