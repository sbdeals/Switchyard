"use client";

import { useId, useState } from "react";
import { Check, Hand, X } from "lucide-react";
import type { Approval } from "@/agent/lib/core/types";
import { api, problemText } from "@/agent/components/shell/api";
import { cn } from "@/agent/lib/utils";

const OUTCOME: Partial<Record<Approval["status"], { text: string; good: boolean | null }>> = {
  approved: { text: "You said OK. It is running…", good: null },
  done: { text: "Done with your OK", good: true },
  failed: { text: "You said OK, but it didn't work", good: false },
  refused: { text: "You said no. Nothing was changed.", good: null },
  expired: { text: "Too old to answer. Nothing was changed.", good: null },
};

/**
 * What is about to happen, in full, before it happens. The words come from
 * Switchyard, which will do exactly this; the assistant cannot write on it.
 */
export function ApprovalCard({ approval, onChange }: { approval: Approval; onChange?: (approval: Approval) => void }) {
  const { plan, actor, status } = approval;
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<"approved" | "refused" | null>(null);
  const [problem, setProblem] = useState("");
  const id = useId();
  const fields = plan.fields ?? [];
  const complete = fields.every((field) => values[field.key]?.trim());

  const answer = async (choice: "approved" | "refused") => {
    setBusy(choice);
    setProblem("");
    try {
      const { approval: next } = await api<{ approval: Approval }>(`/api/agent/approvals/${approval.id}`, {
        body: { answer: choice, ...(choice === "approved" && fields.length ? { fields: values } : {}) },
      });
      setValues({});
      onChange?.(next);
    } catch (error) {
      setProblem(problemText(error));
    } finally {
      setBusy(null);
    }
  };

  if (status !== "waiting") {
    const outcome = OUTCOME[status]!;
    const { result } = approval;
    // One that was taken back has expired as well, and its result says why.
    const end = status === "expired" && result ? `${result} Nothing was changed.` : result && status !== "refused" ? `${outcome.text}: ${result}` : outcome.text;
    const Icon = outcome.good === true ? Check : outcome.good === false ? X : Hand;
    return (
      <div className="flex items-start gap-2.5 rounded-xl border border-[var(--color-rule)] bg-[var(--color-surface)]/60 px-3.5 py-2.5 text-sm">
        <Icon
          aria-hidden="true"
          className={cn("mt-0.5 size-4 shrink-0", outcome.good === true ? "text-[var(--color-ok)]" : outcome.good === false ? "text-[var(--color-danger)]" : "text-[var(--color-fg-subtle)]")}
        />
        <div className="min-w-0">
          <p>{plan.title}</p>
          <p className="text-[13px] text-[var(--color-fg-muted)]">{end}</p>
        </div>
      </div>
    );
  }

  return (
    <section
      aria-labelledby={`${id}-title`}
      className="relative overflow-hidden rounded-2xl border border-[var(--color-ask-border)] bg-[var(--color-ask-bg)] px-4 pb-4 pt-3.5 before:absolute before:inset-y-0 before:left-0 before:w-[3px] before:bg-[var(--color-warn-solid)]"
    >
      <h3 id={`${id}-title`} className="display text-lg">{plan.title}?</h3>
      {plan.why && <p className="mt-1 text-[13.5px] leading-snug text-[var(--color-ask-fg)]">{plan.why}</p>}
      {plan.lines.length > 0 && (
        <div className="mt-3 max-h-52 overflow-auto rounded-xl border border-[var(--color-ask-border)]/50 bg-[var(--color-ask-inset)] px-3 py-2.5">
          {plan.verb === "Allow this task"
            ? <p className="mb-1 text-xs font-medium">First action</p>
            : <p className="sr-only">Exactly this will be done:</p>}
          <ul className="space-y-0.5 font-mono text-[12.5px] leading-relaxed text-[var(--color-ask-fg)]">
            {plan.lines.map((line, i) => <li key={i} className="whitespace-pre-wrap break-words">{line}</li>)}
          </ul>
        </div>
      )}
      <form
        className="mt-3 grid gap-3"
        onSubmit={(event) => { event.preventDefault(); if (complete) void answer("approved"); }}
      >
        {fields.length > 0 && (
          <div className="grid gap-2.5">
            {fields.map((field) => (
              <label key={field.key} className="grid gap-1 text-[13px]">
                {field.label}
                <input
                  type={field.secret ? "password" : "text"}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={field.placeholder}
                  value={values[field.key] ?? ""}
                  onChange={(event) => setValues((current) => ({ ...current, [field.key]: event.target.value }))}
                  className="rounded-lg border border-[var(--color-border-control)] bg-[var(--color-bg)] px-3 py-2 text-sm outline-none focus:border-[var(--color-warn-solid)] focus:ring-1 focus:ring-[var(--color-warn-solid)]"
                />
              </label>
            ))}
            <p className="text-xs text-[var(--color-ask-fg)]">This goes straight to the app, not to {actor.name}.</p>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="submit"
            disabled={busy !== null || !complete}
            className="rounded-[10px] bg-[var(--color-warn-solid)] px-4 py-2 text-sm font-semibold text-[var(--color-on-warn)] transition-[filter] hover:brightness-110 disabled:opacity-50"
          >
            {busy === "approved" ? "Doing it…" : `OK, ${lowerFirst(plan.verb ?? "do it")}`}
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void answer("refused")}
            className="rounded-[10px] border border-[var(--color-ask-border)] px-4 py-2 text-sm font-medium hover:bg-[var(--color-ask-inset)] disabled:opacity-50"
          >
            No, don&apos;t
          </button>
          <span className="ml-auto text-xs text-[var(--color-ask-fg)]">Asked by <span className="font-semibold">{actor.name}</span></span>
        </div>
      </form>
      {problem && <p role="alert" className="mt-2.5 text-[13px] text-[var(--color-danger)]">{problem}</p>}
    </section>
  );
}

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
