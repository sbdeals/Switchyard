/** The loudspeaker of this page: says one sentence after the other, and gets quiet at once. */
import { ApiProblem, problemText } from "@/agent/components/shell/api";
import { voiceCall } from "./voice-call";

const SAYS_PER_SECOND = 24_000;
/** Seconds of speech that are made before they are needed. */
const AHEAD = 4;
/** What it said this many seconds ago can still come back through the microphone. */
const ECHO = 1.5;
export const pause = (ms: number) => new Promise<void>((next) => setTimeout(next, ms));

interface Events {
  /** The first sentence is on its way. */
  soon(): void;
  /** Now it can be heard. */
  begins(): void;
  /** Everything was said, or it couldn't be. */
  ends(problem: string | null): void;
}

export class Mouth {
  private ctx: AudioContext | null = null;
  private meter: AnalyserNode | null = null;
  private queue: string[] = [];
  /** What is being said now. `volume` belongs to it alone, so that fading it out doesn't touch what comes next. */
  private speech: { stop: AbortController; volume: GainNode; heard: boolean } | null = null;
  /** It stopped in the middle of a word. The clock of the context stands still, and with it everything that is planned. */
  private held = false;
  /** When the sound that is planned so far ends, on the clock of the context. */
  private until = 0;
  private said: { text: string; until: number }[] = [];
  /** A small or busy computer makes speech slower than it is said. Then a sentence waits until it is complete, so that no word breaks. */
  private slow = false;

  constructor(private readonly on: Events) {}

  get busy(): boolean { return this.speech !== null; }

  /** Browsers play sound only after a click or a key. This is one. */
  unlock(): void {
    const { ctx } = this.open();
    void ctx.resume().then(() => { if (!this.speech) void ctx.suspend(); });
  }

  say(sentences: string[]): void {
    this.queue.push(...sentences);
    if (this.queue.length && !this.speech) void this.speak();
  }

  /** Quiet, now. Closing the request also stops the voice where it is made. */
  hush(): void {
    this.queue = [];
    if (!this.speech || !this.ctx) return;
    const { stop, volume } = this.speech, now = this.ctx.currentTime;
    this.speech = null;
    this.held = false;
    this.until = 0;
    for (const saying of this.said) saying.until = Math.min(saying.until, now);
    stop.abort();
    volume.gain.cancelScheduledValues(now);
    volume.gain.setTargetAtTime(0, now, 0.008);                     // 20 ms: a cut would click
    setTimeout(() => { volume.disconnect(); this.rest(); }, 60);
  }

  /** 1: as always. 0.2: somebody makes a noise. 0: it stops in the middle of a word, and goes on there later. */
  soften(to: number): void {
    const { ctx, speech } = this;
    if (!ctx || !speech) return;
    this.held = to === 0;
    speech.volume.gain.setTargetAtTime(to, ctx.currentTime, to < 1 ? 0.01 : 0.1);
    if (to) void ctx.resume(); else setTimeout(() => { if (this.held) void ctx.suspend(); }, 50);
  }

  /** What it is saying, and what it said just now. */
  lately(): string {
    const now = this.ctx?.currentTime ?? 0;
    return this.said.filter(({ until }) => until > now - ECHO).map(({ text }) => text).join(" ");
  }

  /** How loud it is right now, 0 to 1. */
  level(): number {
    if (!this.meter || !this.speech || this.held) return 0;
    const wave = new Float32Array(this.meter.fftSize);
    this.meter.getFloatTimeDomainData(wave);
    return Math.min(1, Math.sqrt(wave.reduce((sum, value) => sum + value * value, 0) / wave.length) * 6);
  }

  private open(): { ctx: AudioContext; meter: AnalyserNode } {
    this.ctx ??= new AudioContext({ sampleRate: SAYS_PER_SECOND });  // as the voice is made: no clicks between its pieces
    if (!this.meter) {
      this.meter = new AnalyserNode(this.ctx, { fftSize: 1024 });
      this.meter.connect(this.ctx.destination);
    }
    return { ctx: this.ctx, meter: this.meter };
  }

  /** An open loudspeaker costs a little all the time. */
  private rest(): void { if (!this.speech) void this.ctx?.suspend(); }

  private async speak(): Promise<void> {
    const { ctx, meter } = this.open();
    const speech = (this.speech = { stop: new AbortController(), volume: new GainNode(ctx), heard: false });
    const { signal } = speech.stop;
    speech.volume.connect(meter);
    this.on.soon();
    let problem: string | null = null;
    try {
      // Without a click before, or without a loudspeaker, some browsers never answer.
      await Promise.race([ctx.resume(), pause(1_500)]);
      if (!signal.aborted && ctx.state !== "running") throw new ApiProblem("The browser doesn't play sound here. Click once on the page, or check the loudspeaker.");
      // A wireless loudspeaker says it a little later.
      while (!signal.aborted && (this.queue.length || this.until + (ctx.outputLatency || 0) > ctx.currentTime)) {
        if (this.queue.length && (this.slow || this.until - ctx.currentTime < AHEAD)) await this.sentence(this.queue.shift()!, ctx, speech, signal);
        else await pause(50);
      }
    } catch (error) {
      problem = problemText(error);
    }
    if (signal.aborted) return;
    this.hush();
    this.on.ends(problem);
  }

  private async sentence(text: string, ctx: AudioContext, speech: { volume: GainNode; heard: boolean }, signal: AbortSignal): Promise<void> {
    const saying = { text, until: Infinity };
    this.said = [...this.said.filter(({ until }) => until > ctx.currentTime - ECHO), saying];
    const { body } = await voiceCall("say", JSON.stringify({ text }), signal);
    const reader = body!.getReader(), began = ctx.currentTime;
    let rest: Uint8Array = new Uint8Array(0), length = 0, waiting: AudioBuffer[] = [];
    const play = () => {
      for (const buffer of waiting) {
        const source = new AudioBufferSourceNode(ctx, { buffer });
        source.connect(speech.volume);
        const at = Math.max(this.until, ctx.currentTime + 0.03);
        source.start(at);
        this.until = at + buffer.duration;
      }
      waiting = [];
      if (!speech.heard) { speech.heard = true; this.on.begins(); }
    };
    for (let piece = await reader.read(); !piece.done && !signal.aborted; piece = await reader.read()) {
      const bytes = new Uint8Array(rest.length + piece.value.length);
      bytes.set(rest);
      bytes.set(piece.value, rest.length);
      const whole = bytes.length & ~1;                              // a piece can end in the middle of a number
      rest = bytes.subarray(whole);
      if (!whole) continue;
      const samples = Float32Array.from(new Int16Array(bytes.buffer, 0, whole / 2), (value) => value / 32_768);
      const buffer = ctx.createBuffer(1, samples.length, SAYS_PER_SECOND);
      buffer.copyToChannel(samples, 0);
      if (length && ctx.currentTime > this.until) this.slow = true;   // it ran dry in the middle of the sentence
      length += buffer.duration;
      waiting.push(buffer);
      if (!this.slow) play();
    }
    if (signal.aborted) return;
    play();
    this.slow = ctx.currentTime - began > length;
    saying.until = this.until;
  }
}
