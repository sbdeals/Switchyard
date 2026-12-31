import { openEar, type Ear } from "./ear";
import type { LiveCall } from "./live-call";
import { LivePcm } from "./live-pcm";

// WebSocket upgrades carry same-host cookies across ports. Give the SSH forward its own
// loopback host: 127.0.0.2:8080 on Windows, 127.0.0.1:8080 for a localhost or [::1] page.
function localEndpoint() {
  if (location.protocol === "http:" || location.protocol === "https:") {
    if (location.hostname === "127.0.0.1") return "ws://127.0.0.2:8080/ws/amphionlive";
    if (location.hostname === "localhost" || location.hostname === "[::1]") return "ws://127.0.0.1:8080/ws/amphionlive";
  }
  throw new Error("Open the local Switchyard dashboard to call AmphionLive.");
}

const UNREACHABLE = "Can't reach AmphionLive. Check the Mac voice server and the local tunnel on port 8080.";
const INCOMPATIBLE = "Expected an AmphionLive Q&A session with 16 kHz input and 48 kHz output.";
const BUSY = "AmphionLive is already in a call. End that call first.";

/** Native MLX protocol: github.com/AmphionTeam/AmphionLive/blob/main/docs/architecture/frontends.md#the-frame-protocol */
export async function startAmphion(call: LiveCall): Promise<void> {
  if (call.signal.aborted) return;
  const address = localEndpoint();

  return new Promise<void>((resolve, reject) => {
    let socket: WebSocket | undefined, ear: Ear | undefined;
    let closed = false, ready = false, muted = false, interrupted = false;
    let draining: string | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const output = new LivePcm(48_000, (playing) => {
      if (closed) return;
      call.show({ state: playing ? "speaking" : "listening" });
      if (!playing) drained();
    });

    function end() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      call.signal.removeEventListener("abort", end);
      ear?.close();
      output.close();
      if (socket) {
        socket.onopen = socket.onclose = socket.onerror = socket.onmessage = null;
        if (socket.readyState === WebSocket.OPEN) {
          try { socket.send(JSON.stringify({ type: "session.end" })); } catch { /* The tunnel already closed. */ }
        }
        socket.close();
      }
      resolve();
    }
    function fail(problem: string) {
      if (closed) return;
      if (!ear) reject(new Error(problem));
      end();
      if (ear) call.fail(problem);
    }
    function send(data: string | Int16Array<ArrayBuffer>) {
      if (closed) return;
      if (!socket || socket.readyState !== WebSocket.OPEN) return fail(UNREACHABLE);
      // A second of queued microphone audio would make the next interruption arrive late.
      if (socket.bufferedAmount > 32_000) return fail("The connection to AmphionLive fell behind. Start another call.");
      try { socket.send(data); } catch { fail(UNREACHABLE); }
    }
    function drained() {
      if (!draining || output.playing) return;
      send(JSON.stringify({ type: "playback.drained", id: draining }));
      draining = undefined;
    }
    function watchServer() {
      // MLX sends a stats event every 25 frames, including during silence.
      clearTimeout(timer);
      timer = setTimeout(() => fail("AmphionLive stopped responding. Check the Mac and start another call."), 30_000);
    }
    async function listen() {
      const mic = await openEar(({ samples, loud }) => {
        if (!ear || closed) return;
        call.level(output.playing ? output.level() : muted ? 0 : Math.min(1, loud * 12));
        // The model's clock advances on PCM. Keep it running without sending any captured sound.
        send(muted ? new Int16Array(samples.length) : samples);
      }, fail);
      if (closed) return mic.close();
      ear = mic;
      watchServer();
      call.show({ state: "listening", asks: false });
      resolve();
    }
    function receive({ data }: MessageEvent) {
      if (closed) return;
      if (ear) watchServer();
      try {
        if (data instanceof ArrayBuffer) {
          if (!ear) return fail(INCOMPATIBLE);
          if (!interrupted) output.play(new Uint8Array(data));
          return;
        }
        if (typeof data !== "string" || data.length > 65_536) return fail(INCOMPATIBLE);
        const event = JSON.parse(data);
        if (event.type === "error") return fail(event.message === "another session is running" ? BUSY : UNREACHABLE);
        if (!ready) {
          if (event.type !== "session.ready" || event.mode !== "qa" ||
              event.input_sample_rate !== 16_000 || event.output_sample_rate !== 48_000) return fail(INCOMPATIBLE);
          ready = true;
          clearTimeout(timer);
          timer = setTimeout(() => call.show({ asks: true }), 1_000);
          void listen().catch((error) => fail(error.message));
          return;
        }
        switch (event.type) {
          case "session.ready":
          case "tool_call":
            return fail(INCOMPATIBLE);
          case "yield":
            interrupted = true;
            draining = undefined;
            if (output.playing) output.clear();
            else call.show({ state: "listening" });
            break;
          case "reply.started":
            interrupted = false;
            if (!output.playing) call.show({ state: "understanding" });
            break;
          case "reply.done":
            if (!output.playing) call.show({ state: "listening" });
            break;
          case "audio.end":
            if (typeof event.id !== "string" || !event.id || event.id.length > 128) return fail(INCOMPATIBLE);
            draining = event.id;
            drained();
            break;
        }
      } catch { fail("AmphionLive sent an unreadable reply. Check the voice server."); }
    }

    call.signal.addEventListener("abort", end, { once: true });
    call.onMute((value) => { muted = value; });
    void output.open().then(() => {
      if (closed) return;
      timer = setTimeout(() => fail(UNREACHABLE), 30_000);
      socket = new WebSocket(address);
      socket.binaryType = "arraybuffer";
      socket.onopen = () => send(JSON.stringify({ type: "session.start", mode: "qa", playback_feedback: true }));
      socket.onmessage = receive;
      socket.onclose = (event) => fail(event.code === 1013 ? BUSY : UNREACHABLE);
      socket.onerror = () => fail(UNREACHABLE);
    }).catch((error) => fail(error.message));
  });
}
