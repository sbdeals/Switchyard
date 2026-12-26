import { ChevronDown, RotateCcw, TriangleAlert } from "lucide-react";
import { CopyBlock, heading, muted, panel } from "@/components/planner-ui";
import type { Playbook } from "@/lib/migrations/playbook-types";
import { cn } from "@/lib/utils";

const statusStyles = {
  pass: "text-[var(--color-ok)]",
  warning: "text-[var(--color-warn)]",
  blocker: "text-[var(--color-danger)]",
};
const summary = "flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md py-2 font-medium hover:bg-[var(--color-surface)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand)] [&::-webkit-details-marker]:hidden";
const rows = "divide-y divide-[var(--color-border-strong)]";
const steps = "list-decimal space-y-2 pl-5 marker:text-[var(--color-fg-muted)]";

function DisclosureIcon() {
  return <ChevronDown aria-hidden="true" className="ml-auto size-4 shrink-0 text-[var(--color-fg-muted)] group-open:rotate-180" />;
}

export function CutoverRunbook({ book }: { book: Playbook }) {
  return (
    <div className="min-w-0 space-y-4 text-sm leading-relaxed [overflow-wrap:anywhere]">
      <section className={panel}>
        <h3 className={heading}>Preflight checks</h3>
        <p className={cn(muted, "mt-1 mb-2")}>These results use your profile. Verify every assumption during rehearsal.</p>
        <div className={rows}>
          {book.preflight.map((check) => (
            <details key={check.name} className="group" open={check.status === "blocker"}>
              <summary className={summary}>
                <span className={cn("min-w-16 shrink-0 text-xs capitalize", statusStyles[check.status])}>{check.status}</span>
                <span>{check.name}</span>
                <DisclosureIcon />
              </summary>
              <div className="space-y-3 pb-3">
                <p>{check.guidance}</p>
                {check.sql && <CopyBlock label={check.name + " SQL"} text={check.sql} />}
              </div>
            </details>
          ))}
        </div>
      </section>

      <section className={panel}>
        <h3 className={cn(heading, "flex items-center gap-2 text-[var(--color-warn)]")}>
          <TriangleAlert aria-hidden="true" className="size-4" /> Abort criteria
        </h3>
        <ul className="mt-3 list-disc space-y-2 pl-5 marker:text-[var(--color-warn)]">
          {book.abortCriteria.map((condition) => <li key={condition}>{condition}</li>)}
        </ul>
      </section>

      <section className={panel}>
        <h3 className={heading}>Cutover runbook</h3>
        <div className={cn(rows, "mt-2")}>
          {book.phases.map((phase, index) => (
            <details key={phase.title} className="group" open={index === 0}>
              <summary className={summary}>
                <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-[var(--color-brand-soft)] font-mono text-xs">
                  <span className="sr-only">Phase </span>{index + 1}
                </span>
                <span>{phase.title}</span>
                <DisclosureIcon />
              </summary>
              <div className="space-y-3 pt-1 pb-4">
                <ol className={steps}>
                  {phase.steps.map((step) => <li key={step}>{step}</li>)}
                </ol>
                {phase.commands.map((command, i) => (
                  <CopyBlock
                    key={command}
                    label={`Phase ${index + 1} · ${command.startsWith("--") ? "SQL" : "Command"} ${i + 1}`}
                    text={command}
                  />
                ))}
              </div>
            </details>
          ))}
        </div>
      </section>

      <section className={panel}>
        <h3 className={heading}>Verification checklist</h3>
        <p className={cn(muted, "mt-1")}>Check off each rehearsal result before switching traffic. Progress resets when you edit the profile or leave this page.</p>
        <ul role="list" className={rows}>
          {book.verification.map((item) => (
            <li key={item.title} className="space-y-2 py-3 last:pb-0">
              <label className="flex min-h-10 cursor-pointer items-start gap-2">
                <input
                  type="checkbox"
                  autoComplete="off"
                  className="mt-1 size-4 shrink-0 accent-[var(--color-brand-strong)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand)]"
                />
                <span><span className="block font-medium">{item.title}</span>{item.instructions}</span>
              </label>
              {item.sql && <CopyBlock label={item.title + " SQL"} text={item.sql} />}
            </li>
          ))}
        </ul>
      </section>

      <section className={panel}>
        <h3 className={cn(heading, "mb-3 flex items-center gap-2")}>
          <RotateCcw aria-hidden="true" className="size-4" /> Rollback steps
        </h3>
        <ol className={steps}>
          {book.rollback.map((step) => <li key={step}>{step}</li>)}
        </ol>
      </section>
    </div>
  );
}
