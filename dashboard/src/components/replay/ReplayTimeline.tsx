"use client";

import { useMemo, useState, type CSSProperties } from "react";
import { Pause, Play, SkipForward, StepBack, StepForward } from "lucide-react";
import type { ReplayFrame, Severity } from "@/lib/replay/types";
import { cn } from "@/lib/utils";
import styles from "./ReplayTimeline.module.css";

const signal = {
  ok: { label: "Running observed", color: "bg-[var(--color-ok)]", height: "h-3" },
  warn: { label: "Watch", color: "bg-[var(--color-warn)]", height: "h-6" },
  danger: { label: "Attention", color: "bg-[var(--color-danger)]", height: "h-9" },
  unknown: { label: "Idle or unknown", color: "bg-[var(--color-idle)]", height: "h-1" },
} satisfies Record<Severity, { label: string; color: string; height: string }>;

const clock = new Intl.DateTimeFormat("en-GB", { timeStyle: "medium", hourCycle: "h23" });
const date = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });

function interval(frame: ReplayFrame) {
  return `${clock.format(frame.start)}–${clock.format(frame.end)}`;
}

function summary(frame: ReplayFrame, deploys: number) {
  const events = deploys ? ` · ${deploys} deploy event${deploys === 1 ? "" : "s"}` : "";
  return signal[frame.severity].label + events;
}

const stepButton = "inline-flex size-9 items-center justify-center rounded-lg text-[var(--color-fg-muted)] enabled:hover:bg-[var(--color-surface-hover)] enabled:hover:text-[var(--color-fg)] disabled:opacity-40 max-sm:size-11";
const diamond = "size-1.5 rotate-45 bg-[var(--color-violet)]";

export function ReplayTimeline({ frames, index, playing, onSeek, onToggle }: {
  frames: ReplayFrame[];
  index: number;
  playing: boolean;
  onSeek: (index: number) => void;
  onToggle: () => void;
}) {
  const [hovered, setHovered] = useState<number | null>(null);
  const deployCounts = useMemo(() => frames.map((frame) => {
    let count = 0;
    for (const reading of frame.readings.values()) count += reading.deploys.length;
    return count;
  }), [frames]);

  const last = frames.length - 1;
  const frame = frames[index];
  if (!frame) return null;
  const days = date.formatRange(frame.start, frame.end);
  const playLabel = playing ? "Pause replay" : index === last ? "Play from start" : "Play replay";
  const start = frames[0].start;
  const duration = frames[last].end - start;
  const preview = hovered === null ? null : frames[hovered];

  return (
    <section aria-label="Replay timeline" className="min-w-0 p-3 sm:px-5 sm:py-4">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
        <div role="group" aria-label="Playback controls" className="flex items-center gap-1">
          <button type="button" className={stepButton} aria-label="Previous interval" title="Previous interval"
            disabled={index === 0} onClick={() => onSeek(index - 1)}>
            <StepBack aria-hidden className="size-4" />
          </button>
          <button type="button" aria-label={playLabel} title={playLabel} onClick={onToggle}
            className="inline-flex size-9 items-center justify-center rounded-full bg-[var(--color-brand-strong)] text-white hover:bg-[var(--color-brand-deep)] max-sm:size-11">
            {playing ? <Pause aria-hidden className="size-4 fill-current" /> : <Play aria-hidden className="ml-0.5 size-4 fill-current" />}
          </button>
          <button type="button" className={stepButton} aria-label="Next interval" title="Next interval"
            disabled={index === last} onClick={() => onSeek(index + 1)}>
            <StepForward aria-hidden className="size-4" />
          </button>
          <button type="button" className={cn(stepButton, "w-auto gap-1.5 px-2 text-xs font-medium max-sm:w-auto")}
            disabled={index === last} onClick={() => onSeek(last)}>
            <SkipForward aria-hidden className="size-3.5" /> Latest
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-x-2 text-xs text-[var(--color-fg-muted)]">
          <span>{days}</span>
          <span className="font-mono text-sm font-medium text-[var(--color-fg)]">{interval(frame)}</span>
          <span>local</span>
        </div>
        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5 text-xs text-[var(--color-fg-muted)] lg:ml-auto">
          {Object.values(signal).map(({ label, color }) => (
            <span className="inline-flex items-center gap-1.5" key={label}>
              <span aria-hidden className={cn("size-2 rounded-sm", color)} /> {label}
            </span>
          ))}
          <span className="inline-flex items-center gap-1.5"><span aria-hidden className={diamond} /> Deploy</span>
        </div>
      </div>

      <div className="relative mt-2 h-14 rounded focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[var(--color-brand)]">
        <div aria-hidden className="flex h-full forced-colors:hidden">
          {frames.map(({ severity }, i) => (
            <div key={i} className={cn("relative flex flex-1 items-end justify-center rounded-sm px-px pb-1 sm:px-[1.5px]",
              hovered === i && "bg-[var(--color-surface-hover)]",
              index === i && "bg-[var(--color-brand-soft)] ring-2 ring-[var(--color-brand)]")}>
              {deployCounts[i] > 0 && <span className={cn(diamond, "absolute top-1")} />}
              <span className={cn("w-full rounded-[2px]", signal[severity].color, signal[severity].height)} />
            </div>
          ))}
        </div>
        <input type="range" min={0} max={last} step={1} value={index} aria-label="Replay time"
          aria-valuetext={`${days}, ${interval(frame)} local, ${summary(frame, deployCounts[index])}, interval ${index + 1} of ${frames.length}`}
          style={{ "--frame-width": `${100 / frames.length}%` } as CSSProperties}
          className={cn(styles.scrubber, "absolute inset-0 size-full cursor-ew-resize touch-pan-y opacity-0 forced-colors:opacity-100")}
          onPointerDown={() => { if (playing) onSeek(index); }}
          onChange={(e) => onSeek(e.currentTarget.valueAsNumber)}
          onPointerMove={(e) => {
            if (e.pointerType !== "mouse") return;
            const { left, width } = e.currentTarget.getBoundingClientRect();
            const i = Math.floor((e.clientX - left) / width * frames.length);
            setHovered(Math.min(last, Math.max(0, i)));
          }}
          onPointerLeave={() => setHovered(null)}
          onKeyDown={() => setHovered(null)}
        />
        {preview && hovered !== null && (
          <div aria-hidden className="pointer-events-none absolute bottom-full z-10 mb-1 w-52 max-w-full rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface)] px-2 py-1.5 text-center text-xs shadow-lg"
            style={{ left: `clamp(0px, calc(${(hovered + 0.5) / frames.length * 100}% - 6.5rem), 100% - 13rem)` }}>
            <div className="font-mono">{interval(preview)}</div>
            <div className="text-[var(--color-fg-muted)]">{summary(preview, deployCounts[hovered])}</div>
          </div>
        )}
      </div>
      <div aria-hidden className="relative mt-2 flex justify-between font-mono text-[11px] text-[var(--color-fg-muted)]">
        <span>{clock.format(start)}</span>
        {[0.25, 0.5, 0.75].map((tick) => (
          <span key={tick} style={{ left: `${tick * 100}%` }} className={cn("absolute -translate-x-1/2", tick !== 0.5 && "max-sm:hidden")}>
            {clock.format(start + duration * tick)}
          </span>
        ))}
        <span>{clock.format(frames[last].end)}</span>
      </div>
    </section>
  );
}
