"use client";

import { useEffect, useState } from "react";
import { ArrowUpRight, Check, ChevronRight, Hand, X } from "lucide-react";
import type { Step } from "@/agent/lib/core/types";
import { cn } from "@/agent/lib/utils";
import { duration } from "@/agent/components/shell/words";
import { goesOn, linesOf, type Line } from "./conversation-state";

/** After this many, the finished ones fold away. */
const SHOWN = 5;
const NOTHING: Step[] = [];
const NO_PAGES: ReadonlyMap<string, string> = new Map();
const small = "underline decoration-[var(--color-border-strong)] underline-offset-4 hover:text-[var(--color-fg)] hover:decoration-current";

/** What was done for an answer: quiet, but all of it. */
export function Steps({ steps, finished, onStop, pages = NO_PAGES }: {
  steps: readonly Step[];
  finished: boolean;
  /** Call one of its helpers back. */
  onStop?: (helper: string) => void;
  /** The names that the apps have now, and the whole address of each. */
  pages?: ReadonlyMap<string, string>;
}) {
  const [open, setOpen] = useState(false);
  const lines = linesOf(steps);
  if (lines.length === 0) return null;
  const old = lines.slice(0, -SHOWN).filter((line) => !goesOn(line));
  return (
    <div className="mb-3 text-[13px] text-[var(--color-fg-muted)]">
      {old.length > 0 && (
        <button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open} className="mb-1.5 inline-flex items-center gap-1 text-xs text-[var(--color-fg-subtle)] hover:text-[var(--color-fg)]">
          <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} aria-hidden="true" />
          {open ? "Show less" : `${old.length} earlier ${old.length === 1 ? "step" : "steps"}`}
        </button>
      )}
      <ol className="grid gap-1.5" aria-label="What was done" aria-live={finished ? undefined : "polite"}>
        {(open ? lines : lines.filter((line) => !old.includes(line))).map((line) => <StepLine key={line.step.id} {...line} {...{ onStop, pages }} />)}
      </ol>
    </div>
  );
}

function StepLine({ step, inside, onStop, pages }: Line & { onStop?: (helper: string) => void; pages: ReadonlyMap<string, string> }) {
  const [open, setOpen] = useState(false);
  // While a helper is at work, what it does is worth seeing. Later it is there for whoever asks.
  const name = step.state === "done" ? [...pages.keys()].find((host) => step.title.endsWith(` ${host}`)) : undefined;
  const shown = open || goesOn({ step, inside }) ? inside : [];
  return (
    <li>
      <div className="flex items-start gap-2">
        <StepIcon state={step.state} />
        {step.detail || inside.length > 0 ? (
          <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)} className="min-w-0 text-left decoration-dotted [overflow-wrap:anywhere] underline-offset-4 hover:text-[var(--color-fg)] hover:underline">
            {step.title}
          </button>
        ) : <span className="min-w-0 [overflow-wrap:anywhere]">{step.title}</span>}
        <span className="ml-auto flex shrink-0 gap-2.5 pl-3 pt-px text-xs tabular-nums text-[var(--color-fg-subtle)]">
          {name && (
            <a href={pages.get(name)} target="_blank" rel="noreferrer" className={cn(small, "inline-flex items-center gap-0.5")}>
              Open<ArrowUpRight className="size-3" aria-hidden="true" /><span className="sr-only"> {name} in a new tab</span>
            </a>
          )}
          {onStop && step.helper === step.id && step.state === "running" && (
            <button type="button" onClick={() => onStop(step.id)} className={small}>
              Stop<span className="sr-only"> this helper</span>
            </button>
          )}
          {step.state === "running" ? <Since at={step.startedAt} /> : step.state === "waiting" ? "waiting" : step.ms !== null ? duration(step.ms) : ""}
        </span>
      </div>
      {open && step.detail && (
        <pre className="mb-1 ml-6 mt-1.5 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--color-rule)] bg-[var(--color-code-bg)] p-2.5 font-mono text-xs leading-relaxed">{step.detail}</pre>
      )}
      {shown.length > 0 && (
        <ol className="ml-[7px] mt-1.5 grid gap-1.5 border-l border-dashed border-[var(--color-border-strong)] pl-[17px]">
          {shown.map((one) => <StepLine key={one.id} step={one} inside={NOTHING} pages={pages} />)}
        </ol>
      )}
    </li>
  );
}

function StepIcon({ state }: { state: Step["state"] }) {
  if (state === "running") {
    return (
      <span className="mt-0.5 grid size-4 shrink-0 place-items-center" role="img" aria-label="Running">
        <span className="size-2 animate-pulse rounded-full bg-[var(--color-brand)] shadow-[0_0_0_3px_var(--color-brand-soft)]" />
      </span>
    );
  }
  const [Icon, color, label] = state === "done" ? [Check, "var(--color-ok)", "Done"] as const
    : state === "waiting" ? [Hand, "var(--color-warn)", "Waiting for your OK"] as const
      : state === "refused" ? [Hand, "var(--color-fg-subtle)", "You said no"] as const
        : [X, "var(--color-danger)", "Didn't work"] as const;
  return <Icon className="mt-0.5 size-4 shrink-0" style={{ color }} strokeWidth={2.4} role="img" aria-label={label} />;
}

export function Since({ at }: { at: number }) {
  const [now, setNow] = useState(at);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);
  return now - at < 1_500 ? null : duration(now - at);
}
