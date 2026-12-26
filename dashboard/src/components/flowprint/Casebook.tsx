"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowRight, ChevronLeft, ChevronRight, ListOrdered, X } from "lucide-react";
import { project } from "@/lib/flowprint/analysis";
import { count, duration } from "@/lib/flowprint/format";
import type { Handoff, Journey } from "@/lib/flowprint/types";
import { cn } from "@/lib/utils";

interface Props {
  journeys: Journey[];
  rescuedOnly?: boolean;
  targetMs: number;
  selected: Handoff | null;
  cutPercent: number;
  onClose: () => void;
}

const PAGE_SIZE = 8;
const iconButton = "grid size-10 shrink-0 place-items-center rounded-lg text-fg-muted hover:bg-surface-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-violet disabled:pointer-events-none disabled:opacity-40";

export function Casebook({ journeys, rescuedOnly, targetMs, selected, cutPercent, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const group = useId();
  const slowest = useMemo(() => [...journeys].sort((a, b) => b.duration - a.duration), [journeys]);
  const [position, setPosition] = useState(0);
  const index = position < slowest.length ? position : 0;
  const start = index - index % PAGE_SIZE;
  const page = slowest.slice(start, start + PAGE_SIZE);
  const active = slowest[index];

  useEffect(() => {
    const panel = dialog.current!;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    panel.showModal();
    return () => {
      panel.close();
      document.body.style.overflow = overflow;
    };
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-labelledby={title}
      onClose={(event) => {
        // Ignore a queued close from React's development-only effect cleanup.
        if (!event.currentTarget.open) onClose();
      }}
      className="m-auto w-[min(54rem,96vw)] max-w-none rounded-2xl border border-border-strong bg-bg-elevated text-sm text-fg shadow-2xl backdrop:bg-black/65 backdrop:backdrop-blur-sm"
    >
      <div className="flex h-[min(42rem,92dvh)] min-h-96 flex-col">
        <header className="flex items-center gap-3 border-b border-border-strong px-4 py-3 sm:px-6">
          <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-violet-soft text-violet">
            <ListOrdered aria-hidden="true" size={18} />
          </span>
          <div className="flex-1">
            <h2 id={title} className="text-base font-semibold">{rescuedOnly ? "Would move within target" : "Case details"}</h2>
            <p className="text-xs text-fg-muted">{count(slowest.length)} {slowest.length === 1 ? "case" : "cases"} · Slowest first</p>
          </div>
          <button type="button" className={iconButton} aria-label="Close case details" onClick={() => dialog.current?.close()}>
            <X size={18} aria-hidden="true" />
          </button>
        </header>
        {active && (
          <div className="grid min-h-0 flex-1 grid-rows-[auto_minmax(0,1fr)] md:grid-cols-[15rem_minmax(0,1fr)] md:grid-rows-1">
            <div className="flex min-h-0 flex-col border-border-strong bg-bg/50 max-md:border-b md:border-r">
              <div className="flex items-center justify-between gap-1 px-2 py-1">
                <button type="button" aria-label="Previous cases" className={iconButton} disabled={!start} onClick={() => setPosition(start - PAGE_SIZE)}>
                  <ChevronLeft size={18} aria-hidden="true" />
                </button>
                <span className="text-xs text-fg-muted tabular-nums" aria-live="polite">
                  {count(start + 1)}–{count(start + page.length)} of {count(slowest.length)}
                </span>
                <button type="button" aria-label="Next cases" className={iconButton} disabled={start + PAGE_SIZE >= slowest.length} onClick={() => setPosition(start + PAGE_SIZE)}>
                  <ChevronRight size={18} aria-hidden="true" />
                </button>
              </div>
              <div key={start} role="radiogroup" aria-label="Choose a case" className="grid gap-1 overflow-y-auto px-2 pb-2 max-md:max-h-[19dvh] max-md:grid-cols-2">
                {page.map((journey, offset) => (
                  <label key={journey.id} className="relative">
                    <input
                      className="peer absolute inset-0 size-full cursor-pointer opacity-0"
                      type="radio"
                      name={group}
                      checked={journey === active}
                      onChange={() => setPosition(start + offset)}
                    />
                    <span className="flex flex-wrap items-center justify-between gap-x-2 rounded-lg border border-transparent px-2 py-2 text-xs peer-checked:border-violet peer-checked:bg-violet-soft peer-hover:bg-surface-hover peer-focus-visible:-outline-offset-4 peer-focus-visible:outline-2 peer-focus-visible:outline-violet md:px-3 md:py-3">
                      <span className="font-mono font-semibold">{journey.id}</span>
                      <span className="tabular-nums">{duration(journey.duration)}</span>
                      <span className={cn("mt-0.5 w-full", journey.duration > targetMs ? "text-warn" : "text-ok")}>
                        {journey.duration > targetMs ? "Over target" : "On time"}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
            </div>
            <Timeline key={active.id} journey={active} selected={selected} cutPercent={cutPercent} targetMs={targetMs} />
          </div>
        )}
      </div>
    </dialog>
  );
}

function Timeline({ journey, selected, cutPercent, targetMs }: Omit<Props, "journeys" | "onClose"> & { journey: Journey }) {
  const result = selected && project([journey], selected, cutPercent, targetMs);
  return (
    <section
      aria-label={`Timeline for case ${journey.id}`}
      tabIndex={0}
      className="overflow-y-auto p-4 focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-violet sm:p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">Case <span className="font-mono">{journey.id}</span></h3>
        <span className="text-xs text-fg-muted">{journey.events.length} events · UTC</span>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-border-strong bg-surface px-4 py-3 tabular-nums">
        <strong title={`${count(journey.duration)} milliseconds`} className="text-lg">{duration(journey.duration)}</strong>
        {result && result.saved > 0 && (
          <>
            <ArrowRight aria-hidden="true" size={16} className="text-fg-muted" />
            <strong className="text-lg text-teal">{duration(result.median)}</strong>
            <span className="text-xs text-teal">projected</span>
          </>
        )}
        <p className="w-full text-xs text-fg-muted">
          {result?.rescued ? "Would meet" : journey.duration <= targetMs ? "Meets" : "Exceeds"} the {duration(targetMs)} target
          {result && result.saved > 0 && ` · ${duration(result.saved)} saved with a ${cutPercent}% cut`}
        </p>
      </div>
      <ol className="mt-5">
        {journey.events.map(({ at, stage }, i) => {
          const previous = journey.events[i - 1];
          const gap = previous && at - previous.at;
          const changed = gap > 0 && previous.stage === selected?.from && stage === selected.to && cutPercent > 0;
          const timestamp = new Date(at).toISOString();
          return (
            <li key={i} className="relative pl-6">
              {previous && (
                <div className={cn("relative flex flex-wrap items-center gap-x-1.5 py-3 text-xs tabular-nums", changed ? "text-teal" : "text-fg-muted")}>
                  <span aria-hidden="true" className={cn("absolute -top-2 -bottom-2.5 -left-5 w-px", changed ? "bg-teal" : "bg-border-strong")} />
                  <span className="sr-only">Elapsed </span>{duration(gap)}
                  {changed && (
                    <>
                      <ArrowRight aria-hidden="true" size={13} />
                      <span>{duration(gap - gap * cutPercent / 100)} projected</span>
                    </>
                  )}
                </div>
              )}
              <div className="relative flex flex-wrap items-center justify-between gap-x-3">
                <span aria-hidden="true" className={cn("absolute -left-6 size-[9px] rounded-full", changed ? "bg-teal" : "bg-violet")} />
                <span className="font-medium [overflow-wrap:anywhere]">{stage}</span>
                <time className="font-mono text-xs text-fg-muted" dateTime={timestamp}>
                  {timestamp.replace("T", " ").replace(/(?:\.000)?Z$/, "")}
                </time>
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
