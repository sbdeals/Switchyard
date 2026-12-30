/** Mono, signed 16-bit little-endian audio. Keep every scheduled source within reach until it actually finishes. */
export class LivePcm {
  private readonly ctx: AudioContext;
  private readonly wave = new Float32Array(1024);
  private meter?: AnalyserNode;
  private readonly sources = new Set<AudioBufferSourceNode>();
  private until = 0;
  private closed = false;
  private cancelOpen?: () => void;

  constructor(private readonly rate: number, private readonly change: (playing: boolean) => void) {
    this.ctx = new AudioContext({ sampleRate: rate });
  }

  /** Call on the user's click, before any network request. A browser can leave resume pending forever. */
  async open(): Promise<void> {
    const blocked = new Error("The browser couldn't play sound. Check the loudspeaker and start another call.");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([this.ctx.resume(), new Promise<never>((_, reject) => {
        this.cancelOpen = () => reject(blocked);
        timer = setTimeout(this.cancelOpen, 2_000);
      })]);
      if (this.closed || this.ctx.state !== "running") throw blocked;
      this.meter = this.ctx.createAnalyser();
      this.meter.fftSize = this.wave.length;
      this.meter.connect(this.ctx.destination);
    } catch {
      this.close();
      throw blocked;
    } finally {
      clearTimeout(timer);
      this.cancelOpen = undefined;
    }
  }

  get playing(): boolean { return this.sources.size > 0; }

  level(): number {
    if (!this.playing || !this.meter) return 0;
    this.meter.getFloatTimeDomainData(this.wave);
    return Math.min(1, Math.sqrt(this.wave.reduce((sum, v) => sum + v * v, 0) / this.wave.length) * 6);
  }

  play(bytes: Uint8Array): void {
    if (this.closed) return;
    const { ctx, rate, meter } = this;
    const samples = bytes.byteLength / 2;
    if (!meter || !samples || !Number.isInteger(samples)) throw new Error("The call sent unreadable audio.");
    const at = this.until > ctx.currentTime ? this.until : ctx.currentTime + 0.03;
    if (at + samples / rate - ctx.currentTime > 30 || this.sources.size >= 1_024) {
      throw new Error("Audio playback fell too far behind. Start another call.");
    }
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const buffer = ctx.createBuffer(1, samples, rate);
    const wave = buffer.getChannelData(0);
    for (let i = 0; i < samples; i++) wave[i] = data.getInt16(i * 2, true) / 32_768;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(meter);
    source.onended = () => {
      source.disconnect();
      if (this.sources.delete(source) && !this.playing) this.change(false);
    };
    source.start(at);
    this.until = at + buffer.duration;
    this.sources.add(source);
    if (this.sources.size === 1) this.change(true);
  }

  /** A correction cuts off both the current word and everything waiting behind it. */
  clear(): void {
    this.until = 0;
    if (!this.playing) return;
    for (const source of this.sources) {
      source.onended = null;
      source.stop();
      source.disconnect();
    }
    this.sources.clear();
    if (!this.closed) this.change(false);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cancelOpen?.();
    this.clear();
    this.meter?.disconnect();
    void this.ctx.close().catch(() => {});
  }
}
