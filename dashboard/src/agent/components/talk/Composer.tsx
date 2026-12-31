"use client";

import Link from "next/link";
import { useLayoutEffect, useRef } from "react";
import { ArrowUp, AudioLines, Mic, MicOff, Square, VolumeX, X } from "lucide-react";
import { cn } from "@/agent/lib/utils";
import type { VoiceControls } from "./use-voice";

const round = "grid size-10 shrink-0 place-items-center rounded-xl transition-colors disabled:opacity-40";
const quiet = "text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-fg)]";

/** Where you type or talk. */
export function Composer({ name, text, onText, onSend, onStop, answering, disabled, voice, start }: {
  name: string;
  text: string;
  onText: (text: string) => void;
  onSend: () => void;
  onStop: () => void;
  /** An answer is being written. */
  answering: boolean;
  /** Nothing can be sent right now. */
  disabled: boolean;
  voice: VoiceControls;
  /** Stands before the words. */
  start?: React.ReactNode;
}) {
  const { state } = voice;
  const sendText = () => {
    if (voice.inCall) voice.stop();
    onSend();
  };
  const talking = !voice.inCall && (state === "opening" || state === "listening" || state === "understanding");
  // What was typed before stays, and comes back when the person has said something else.
  const shown = talking ? voice.heard : text;
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 200)}px`;
    if (talking) element.scrollTop = element.scrollHeight;
  }, [shown, talking]);

  return (
    <div
      className={cn(
        "flex flex-wrap items-end gap-1.5 rounded-[20px] border bg-[var(--color-bg-elevated)] py-2 pl-4 pr-2 shadow-[0_18px_60px_-24px_#7c3aed66] transition-colors",
        voice.callName && "@container justify-end",
        state === "listening" && !voice.muted ? "border-[var(--color-brand)]" : "border-[var(--color-border-control)] focus-within:border-[var(--color-brand)]",
      )}
    >
      {start}
      <textarea
        ref={field}
        data-talk
        rows={1}
        value={shown}
        readOnly={talking}
        aria-label={`Message to ${name}`}
        placeholder={voice.inCall ? "Type to end the call" : state === "listening" ? (voice.held ? "Let go when you're done" : "Listening…") : voice.asks ? "Allow the microphone…" : talking ? "One moment…" : `Ask ${name} anything…`}
        onChange={(event) => { if (voice.inCall) voice.stop(); onText(event.target.value); }}
        onKeyDown={(event) => {
          // Enter that finishes a word in a Japanese or Chinese keyboard is not "send".
          if (talking || event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          if (!answering && !disabled && text.trim()) sendText();
        }}
        className={cn(
          "max-h-[200px] min-w-0 flex-1 resize-none self-center bg-transparent py-2 text-[15px] leading-relaxed outline-none placeholder:text-[var(--color-fg-subtle)]",
          // Keep the attachment button beside the text and put the named call controls below on narrow screens.
          voice.callName && "@max-[25rem]:basis-[calc(100%-2.5rem)]",
        )}
      />
      <p role="status" className="sr-only">{voice.said && `You said: ${voice.said}`}</p>
      {voice.on && <VoiceButtons name={name} voice={voice} talking={talking} />}
      {voice.on === false && (
        <Link href="/agent/settings#voice" title={`Talk to ${name}. Voice is off: switch it on in the settings.`} className={cn(round, quiet)}>
          <Mic className="size-[18px]" aria-hidden="true" /><span className="sr-only">Switch voice on</span>
        </Link>
      )}
      {answering && !talking ? (
        <button type="button" onClick={onStop} title="Stop the answer" className={cn(round, "bg-[var(--color-surface-hover)] hover:text-[var(--color-danger)]")}>
          <Square className="size-3.5 fill-current" aria-hidden="true" /><span className="sr-only">Stop the answer</span>
        </button>
      ) : (
        <button
          type="button"
          onClick={() => (talking ? voice.done() : sendText())}
          disabled={talking ? state !== "listening" : disabled || !text.trim()}
          title="Send"
          className={cn(round, "bg-[var(--color-brand-strong)] text-white hover:bg-[var(--color-brand-deep)]")}
        >
          <ArrowUp className="size-[18px]" aria-hidden="true" /><span className="sr-only">Send</span>
        </button>
      )}
    </div>
  );
}

/** Two buttons that never move: the first ends it, the second gives you the word. */
function VoiceButtons({ name, voice, talking }: { name: string; voice: VoiceControls; talking: boolean }) {
  const { state, handsFree } = voice;
  /** The finger or the mouse was there already when the click comes. A keyboard or a screen reader only clicks. */
  const touched = useRef(false);
  if (voice.inCall) {
    const mute = voice.muted ? "Unmute microphone" : "Mute microphone";
    return <>
      <button type="button" onClick={voice.toggleMute} aria-pressed={voice.muted} disabled={state === "opening"}
        className={cn(round, quiet)} title={mute} aria-label={mute}>
        {voice.muted ? <MicOff className="size-[18px]" /> : <Mic className="size-[18px]" />}
      </button>
      <button type="button" onClick={voice.stop} className={cn(round, "bg-[var(--color-brand-soft)] text-[var(--color-brand)]")}
        aria-label="End call" title="End call (Esc)"><X className="size-[18px]" /></button>
    </>;
  }
  const end = handsFree ? "End the conversation by voice" : talking ? "Don't send it" : "Be quiet";
  return (
    <>
      {state === "off" ? (
        <button
          type="button"
          aria-pressed={handsFree}
          onClick={() => voice.setHandsFree(!handsFree)}
          title={handsFree ? end : voice.callName ? `Send microphone audio to ${voice.callName}` : "Talk back and forth, without clicking again"}
          className={cn(round, handsFree ? "bg-[var(--color-brand-soft)] text-[var(--color-brand)]" : quiet, voice.callName && "flex w-auto gap-1.5 px-2 text-[13px]")}
        >
          <AudioLines className="size-[18px]" aria-hidden="true" />{voice.callName ?? <span className="sr-only">Talk back and forth</span>}
        </button>
      ) : (
        <button type="button" onClick={voice.stop} title={`${end} (Esc)`} className={cn(round, handsFree ? "bg-[var(--color-brand-soft)] text-[var(--color-brand)]" : quiet)}>
          {talking ? <X className="size-[18px]" aria-hidden="true" /> : <VolumeX className="size-[18px]" aria-hidden="true" />}
          <span className="sr-only">{end}</span>
        </button>
      )}
      <button
        type="button"
        data-microphone
        aria-pressed={talking}
        onPointerDown={(event) => { if (event.button === 0) { touched.current = true; voice.press(); } }}
        onClick={() => {
          if (!touched.current) { voice.press(); voice.release(); }
          touched.current = false;
        }}
        onContextMenu={(event) => event.preventDefault()}
        title={state === "listening" ? "Done" : "Talk: click, or hold it down while you talk. The space bar does the same."}
        className={cn(
          round, "touch-none select-none [-webkit-touch-callout:none]",
          talking ? "bg-[var(--color-brand-strong)] text-white hover:bg-[var(--color-brand-deep)]" : "bg-[var(--color-surface-hover)] hover:text-[var(--color-brand)]",
          state === "opening" && "motion-safe:animate-pulse",
        )}
      >
        <Mic className="size-[18px]" aria-hidden="true" /><span className="sr-only">Talk to {name}</span>
      </button>
    </>
  );
}
