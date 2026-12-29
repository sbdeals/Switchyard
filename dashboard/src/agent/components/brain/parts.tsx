"use client";

import { Check, ExternalLink, LoaderCircle } from "lucide-react";
import type { BrainState, ModelOption } from "@/agent/lib/models/types";
import { button } from "@/agent/components/shell/panel-ui";
import { cn } from "@/agent/lib/utils";

const TONES: Record<BrainState["stage"], string> = {
  none: "var(--color-warn-solid)", getting: "var(--color-brand)", waking: "var(--color-brand)", reading: "var(--color-brand)", answering: "var(--color-brand)", ready: "var(--color-brand)",
  failing: "var(--color-warn-solid)", memory: "var(--color-danger)", gone: "var(--color-danger)", refused: "var(--color-danger)",
};
const BUSY: readonly BrainState["stage"][] = ["getting", "waking", "reading", "answering"];

/** How the brain is, as a signal beside the track. */
export function Lamp({ stage, className }: { stage: BrainState["stage"]; className?: string }) {
  return (
    <span aria-hidden="true" className={cn("relative inline-block size-2.5 shrink-0 rounded-full", className)} style={{ background: TONES[stage] }}>
      <span className={cn("absolute -inset-[5px] rounded-full opacity-25", BUSY.includes(stage) && "motion-safe:animate-pulse")} style={{ background: TONES[stage] }} />
    </span>
  );
}

export function Bar({ share, label }: { share: number; label: string }) {
  return (
    <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)} className="h-1.5 overflow-hidden rounded-full bg-[var(--color-surface-hover)]">
      <div className="h-full rounded-full bg-[var(--color-brand)] transition-[width] duration-700" style={{ width: `${Math.min(100, Math.max(2, share * 100))}%` }} />
    </div>
  );
}

export function Spinner({ children }: { children: React.ReactNode }) {
  return <><LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" /> {children}</>;
}

/** Leads out of Switchyard, and says so. */
export function Outside({ href, strong, children }: { href: string; strong?: boolean; children: React.ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className={strong ? button.strong : "inline-flex items-center gap-1 text-[13.5px] text-[var(--color-brand)] underline-offset-4 hover:underline"}>
      {children} <ExternalLink className="size-3.5" aria-hidden="true" /><span className="sr-only">(opens in a new tab)</span>
    </a>
  );
}

/** One model to choose. `side`: what it costs or how big it is. `action`: a button, or that it is in use. */
export function ModelRow({ option, used, side, action, note, children }: {
  option: ModelOption; used: boolean; side?: React.ReactNode; action?: React.ReactNode; note?: React.ReactNode; children?: React.ReactNode;
}) {
  return (
    <li className={cn("rounded-xl border px-4 py-3", used ? "border-[var(--color-brand)]/60 bg-[var(--color-brand)]/6" : "border-[var(--color-border-strong)]/70")}>
      <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2.5">
        <div className="min-w-0 flex-1 basis-60">
          <p className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[14.5px] font-medium">
            {option.name}
            {option.recommended && !used && <span className="rounded-full bg-[var(--color-brand)]/12 px-2 py-0.5 text-[11.5px] font-medium text-[var(--color-brand)]">{option.sizeBytes ? "Best for this computer" : "A good start"}</span>}
          </p>
          {option.line && <p className="mt-0.5 text-[13.5px] leading-relaxed text-[var(--color-fg-muted)]">{option.line}</p>}
          {note && <p className="mt-0.5 text-[13px] leading-relaxed text-[var(--color-fg-subtle)]">{note}</p>}
        </div>
        <div className="flex items-center gap-3 max-sm:w-full max-sm:justify-between">
          {side && <span className="text-[13px] tabular-nums text-[var(--color-fg-muted)]">{side}</span>}
          {used ? <span className="inline-flex items-center gap-1.5 py-2 text-[13px] font-medium text-[var(--color-brand)]"><Check className="size-3.5" aria-hidden="true" /> In use</span> : action}
        </div>
      </div>
      {children && <div className="mt-3 grid gap-2 empty:hidden">{children}</div>}
    </li>
  );
}

/** What is good to know, beside what there is to do. */
export function Know({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <h3 className="text-[13px] font-medium">{title}</h3>
      <p className="mt-1 text-[13px] leading-relaxed text-[var(--color-fg-muted)]">{children}</p>
    </div>
  );
}
