import { api, problemText } from "@/agent/components/shell/api";
import { CALLS, cloudVoice, type CallSettings, type LiveProvider } from "@/agent/lib/voice/providers";
import { SILENT, type VoiceView } from "./voice";

export interface LiveCall {
  signal: AbortSignal;
  show(view: Partial<VoiceView>): void;
  fail(reason: string): void;
  level(value: number): void;
  onMute(fn: (muted: boolean) => void): void;
}

type Start = (provider: LiveProvider, call: LiveCall) => Promise<void>;

async function connect(provider: LiveProvider, call: LiveCall) {
  const start = provider === "openai" ? (await import("./openai-live")).startOpenAI
    : provider === "google" ? (await import("./gemini-live")).startGemini
      : (await import("./amphion-live")).startAmphion;
  call.signal.throwIfAborted();
  await start(call);
}

const idle = { ...SILENT, muted: false };
/** Only a click opens a new session. Old callbacks never own the next call's audio. */
export class LiveSession {
  private view = idle;
  private readonly listeners = new Set<() => void>();
  private current?: AbortController;
  private mute?: (muted: boolean) => void;
  private loud = 0;

  constructor(private readonly start: Start = connect) {}
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  look = () => this.view;
  level = () => this.loud;

  private show(view: typeof idle) {
    this.view = view;
    for (const listener of this.listeners) listener();
  }

  toggleMute = () => {
    if (!this.current || !this.mute) return;
    const muted = !this.view.muted;
    this.mute(muted);
    if (this.current) this.show({ ...this.view, muted });
  };

  stop = () => this.end("");

  private end(problem: string) {
    const old = this.current;
    this.current = this.mute = undefined;
    this.loud = 0;
    old?.abort();
    this.show(problem ? { ...idle, problem } : idle);
  }

  async begin(provider: LiveProvider) {
    if (this.current) return;
    const current = this.current = new AbortController();
    const { signal } = current;
    const fail = (reason: string) => { if (!signal.aborted) this.end(reason); };
    this.show({ ...idle, state: "opening", handsFree: true });
    const timer = setTimeout(() => fail(CALLS[provider] + " didn’t connect. Try again."), 35_000);
    const check = async () => {
      const next = await api<CallSettings>("/api/agent/voice/live", { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
      if (!next.on || next.provider !== provider || (cloudVoice(provider) && (next.private || next.limited || !next.keys[provider]))) {
        throw new Error("Voice settings changed. Start a new call.");
      }
    };
    try {
      await check();
      signal.throwIfAborted();
      // A provider connection can outlive the dashboard's session or live event stream.
      const watch = setInterval(() => void check().catch(() => fail("The call ended. Check your voice settings and connection.")), 10_000);
      signal.addEventListener("abort", () => clearInterval(watch), { once: true });
      await this.start(provider, {
        signal, fail,
        show: (view) => { if (!signal.aborted) this.show({ ...this.view, ...view }); },
        level: (value) => { if (!signal.aborted) this.loud = value; },
        onMute: (fn) => { if (!signal.aborted) this.mute = fn; },
      });
    } catch (error) { fail(problemText(error)); }
    finally { clearTimeout(timer); }
  }
}
