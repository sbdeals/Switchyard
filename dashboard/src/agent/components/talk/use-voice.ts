"use client";

import { useEffect, useEffectEvent, useMemo, useState, useSyncExternalStore } from "react";
import type { AssistantInfo } from "@/agent/lib/assistant/types";
import type { Approval, Message } from "@/agent/lib/core/types";
import { useKeepLive, useLive } from "@/agent/components/shell/live";
import { CALLS } from "@/agent/lib/voice/providers";
import { LiveSession } from "./live-call";
import { SILENT, Voice, type VoiceView } from "./voice";

const silent = () => SILENT;
/** Holding the space bar for this long is meant. Shorter, it was a slip. */
const MEANT_MS = 150;

/** What the page needs from the voice. */
export interface VoiceControls extends VoiceView {
  callName?: string;
  inCall: boolean;
  muted: boolean;
  toggleMute(): void;
  /** The owner switched it on. Null: nobody knows yet. */
  on: boolean | null;
  /** How loud it is right now, 0 to 1. Asked for on every frame. */
  level(): number;
  press(): void;
  release(): void;
  /** Send what was said so far. */
  done(): void;
  /** Forget what was heard, be quiet, end the hands-free conversation. */
  stop(): void;
  setHandsFree(on: boolean): void;
  say(text: string): void;
}

/** The microphone and the loudspeaker of a conversation. */
export function useVoice({ info, conversation, answer, waiting, onHeard, onStop }: {
  info: AssistantInfo | null;
  conversation: string | null;
  /** The last one, also while it is written. */
  answer: Message | undefined;
  /** What waits for an OK. */
  waiting: Approval | undefined;
  /** False: it didn't arrive. */
  onHeard: (text: string) => Promise<boolean>;
  /** The person said "stop". */
  onStop: () => void;
}): VoiceControls {
  const on = info?.voice.on ?? null, speak = info?.voice.speak ?? "never";
  const provider = info?.voice.provider ?? "agent";
  const [live] = useState(() => new LiveSession());
  const call = useSyncExternalStore(live.subscribe, live.look, live.look);
  useEffect(() => {
    window.addEventListener("pagehide", live.stop);
    return () => { window.removeEventListener("pagehide", live.stop); live.stop(); };
  }, [live, on, provider, conversation]);
  useLive((event) => {
    if (event.type === "settings" && (event.area === "voice" || event.area === "brain")) live.stop();
  });
  const name = useEffectEvent(() => info?.name ?? "");
  const heard = useEffectEvent(onHeard);
  const stop = useEffectEvent(onStop);
  const [voice, setVoice] = useState<Voice | null>(null);
  useEffect(() => {
    if (!on) return;
    const made = new Voice({ name: () => name(), heard: (text) => heard(text), stop: () => stop() });
    const timer = window.setTimeout(() => setVoice(made));
    return () => { window.clearTimeout(timer); made.stop(); setVoice(null); };
  }, [on, provider]);
  const local = useSyncExternalStore(voice?.subscribe ?? (() => () => {}), voice?.look ?? silent, silent);
  // A previous call error must not hide the controls for a new local read-aloud.
  const view = call.handsFree || (call.problem && local.state === "off" && !local.problem) ? call : local;
  // Who waits for an answer by voice may look at something else meanwhile.
  useKeepLive(view.waits || view.handsFree || view.state !== "off");

  const id = answer?.id, finished = answer?.status !== "streaming", steps = answer?.steps.length ?? 0;
  const content = answer ? [answer.content, answer.problem].filter(Boolean).join("\n\n") : "";
  useEffect(() => { voice?.enter(conversation); }, [voice, conversation]);
  useEffect(() => { if (id) voice?.follow(id, content, { steps, finished, speak: call.handsFree ? "never" : speak }); }, [voice, id, content, steps, finished, speak, call.handsFree]);
  useEffect(() => { voice?.ask(waiting?.plan.title ?? null); }, [voice, waiting?.plan.title]);

  // The space bar is a microphone button as well, wherever it doesn't mean something else. Where either is let go doesn't matter.
  useEffect(() => {
    if (!voice) return;
    let meant: number | undefined;
    const isButton = (target: EventTarget | null) => target instanceof Element && target.matches("[data-microphone]");
    const isFree = (target: EventTarget | null) => target === document.body || isButton(target)
      || (target instanceof HTMLTextAreaElement && target.matches("[data-talk]") && (target.readOnly || !target.value));
    const down = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
      if (live.look().handsFree) {
        if (event.key === "Escape") { event.preventDefault(); live.stop(); }
        return;
      }
      const { state, handsFree } = voice.look();
      if (event.key === "Escape" && (state !== "off" || handsFree)) {
        event.preventDefault();
        voice.stop();
      } else if (event.key === " " && isFree(event.target)) {
        event.preventDefault();
        if (event.repeat) return;
        live.stop();
        if (isButton(event.target)) voice.press();
        else meant = window.setTimeout(() => { if (!live.look().handsFree) voice.press(); }, MEANT_MS);
      } else if (event.key === "Enter" && state === "listening" && isFree(event.target) && !isButton(event.target)) {
        event.preventDefault();
        void voice.done();
      }
    };
    const up = (event: Event) => {
      window.clearTimeout(meant);
      // Otherwise some browsers also click on the button.
      if (event instanceof KeyboardEvent && event.key === " " && isButton(event.target)) event.preventDefault();
      voice.release();
    };
    const ends = ["keyup", "pointerup", "pointercancel", "blur"];
    window.addEventListener("keydown", down);
    for (const end of ends) window.addEventListener(end, up);
    return () => {
      window.clearTimeout(meant);
      window.removeEventListener("keydown", down);
      for (const end of ends) window.removeEventListener(end, up);
    };
  }, [voice, live]);

  const controls = useMemo(() => ({
    level: () => live.look().handsFree ? live.level() : voice?.level() ?? 0,
    press: () => { live.stop(); voice?.press(); },
    release: () => voice?.release(), done: () => void voice?.done(),
    stop: () => { live.stop(); voice?.stop(); },
    setHandsFree: (hands: boolean) => {
      if (!hands || provider === "agent") { live.stop(); voice?.setHandsFree(hands); return; }
      voice?.stop();
      void live.begin(provider);
    },
    say: (text: string) => { live.stop(); voice?.say(text); },
  }), [voice, live, provider]);
  const callName = provider === "agent" ? undefined : CALLS[provider];
  const hint = call.handsFree ? `${callName} · Conversation only${call.asks ? " · Allow microphone access in your browser." : call.muted ? " · Muted" : ""}` : view.hint;
  return { ...view, on, ...controls, callName, hint, inCall: call.handsFree, muted: call.muted, toggleMute: live.toggleMute };
}
