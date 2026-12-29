/** The microphone of this page, as plain numbers. Nothing of it is kept or sent from here. */

const HEARS_PER_SECOND = 16_000;
/** It hands out this much sound at once. */
export const PIECE_MS = 40;

/** Beside the page, so that a busy page loses nothing. */
const COLLECTOR = `registerProcessor("ear", class extends AudioWorkletProcessor {
  piece = new Int16Array(${HEARS_PER_SECOND * PIECE_MS / 1000}); at = 0; sum = 0;
  process([[samples = []]]) {
    for (const value of samples) {
      this.piece[this.at++] = Math.max(-1, Math.min(1, value)) * 32767;
      this.sum += value * value;
      if (this.at < this.piece.length) continue;
      this.port.postMessage({ samples: this.piece, loud: Math.sqrt(this.sum / this.at) });
      this.at = this.sum = 0;
    }
    return true;
  }
});`;

/** 40 ms of sound, and how loud they are: 0.05 is a person at a desk, 1 the most there is. */
export interface Sound { samples: Int16Array<ArrayBuffer>; loud: number }
export interface Ear { close(): void }

/** Why there can't be a microphone on this page, and what to do. Null: there can. */
export function microphoneProblem(): string | null {
  if (!globalThis.isSecureContext) {
    return `Browsers allow the microphone only on a safe connection. Open Switchyard with https, or on the computer it runs on, at http://localhost${location.port && `:${location.port}`}.`;
  }
  return navigator.mediaDevices && globalThis.AudioWorkletNode ? null : "This browser is too old for the microphone. Update it, or take another one.";
}

function why(error: unknown): string {
  const { name, message } = error instanceof DOMException ? error : { name: "", message: "" };
  if (name === "NotAllowedError") {
    return /system/i.test(message) ? "Your computer keeps the microphone from this browser. Allow it in the privacy settings of the computer."
      : "The browser doesn't allow the microphone here. Click the sign beside the address of this page to allow it.";
  }
  if (name === "NotFoundError") return "There is no microphone here. Plug one in.";
  if (name === "NotSupportedError") return "This browser is too old for the microphone. Update it, or take another one.";
  return "The microphone doesn't answer. Perhaps another program is using it.";
}

/** Opens the microphone. The first time, the browser asks the person. An error's message is for the person. */
export async function openEar(hears: (sound: Sound) => void, lost: (problem: string) => void): Promise<Ear> {
  const problem = microphoneProblem();
  if (problem) throw new Error(problem);
  let stream: MediaStream | undefined, ctx: AudioContext | undefined;
  const close = () => {
    stream?.getTracks().forEach((track) => { track.onended = null; track.stop(); });
    void ctx?.close().catch(() => {});
  };
  const code = URL.createObjectURL(new Blob([COLLECTOR], { type: "text/javascript" }));
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    ctx = new AudioContext({ sampleRate: HEARS_PER_SECOND });
    await ctx.audioWorklet.addModule(code);
    const collector = new AudioWorkletNode(ctx, "ear", { numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit" });
    collector.port.onmessage = ({ data }: MessageEvent<Sound>) => hears(data);
    ctx.createMediaStreamSource(stream).connect(collector);
    stream.getAudioTracks()[0].onended = () => lost("The microphone was switched off or unplugged.");
    return { close };
  } catch (error) {
    close();
    throw new Error(why(error));
  } finally {
    URL.revokeObjectURL(code);
  }
}
