import { cn } from "@/agent/lib/utils";
import { Linked } from "./Linked";

/** Shared look of the panels beside the conversation and of the pages for the owner. */
export function PanelBody({ title, line, children, action }: { title: string; line: string; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-8 pt-5 xl:px-7">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="display text-2xl">{title}</h2>
          <p className="mt-1.5 max-w-md text-sm leading-relaxed text-[var(--color-fg-muted)]">{line}</p>
        </div>
        {action}
      </div>
      <div className="mt-6 grid grid-cols-[minmax(0,1fr)] gap-6">{children}</div>
    </div>
  );
}

export function Group({ title, note, children, className }: { title: string; note?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <section className={className}>
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <h3 className="text-[13px] font-medium text-[var(--color-fg-muted)]">{title}</h3>
        {note && <span className="text-xs text-[var(--color-fg-subtle)]">{note}</span>}
      </div>
      {children}
    </section>
  );
}

export const button = {
  plain: "inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--color-border-strong)] px-3 py-2 text-[13px] font-medium text-[var(--color-fg)] transition-colors hover:bg-[var(--color-surface-hover)] disabled:opacity-50",
  strong: "inline-flex items-center justify-center gap-1.5 rounded-lg bg-[var(--color-brand-strong)] px-3.5 py-2 text-[13px] font-semibold text-white transition-colors hover:bg-[var(--color-brand-deep)] disabled:opacity-50",
  quiet: "inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] text-[var(--color-fg-muted)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-fg)] disabled:opacity-50",
  danger: "inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] text-[var(--color-danger)] transition-colors hover:bg-[var(--color-danger-soft)] disabled:opacity-50",
} as const;

export const field = "w-full rounded-lg border border-[var(--color-border-control)] bg-[var(--color-bg)] px-3 py-2 text-sm outline-none placeholder:text-[var(--color-fg-subtle)] focus:border-[var(--color-brand)] focus:ring-1 focus:ring-[var(--color-brand)]";

/** On or off, as a real switch: role, state and label for everyone. A browser takes the focus from a button with `disabled`, so this one only says it. */
export function Switch({ on, label, disabled, onChange }: { on: boolean; label: string; disabled?: boolean; onChange: (on: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      aria-disabled={disabled || undefined}
      onClick={() => { if (!disabled) onChange(!on); }}
      className={cn(
        "relative h-6 w-10 shrink-0 rounded-full border transition-colors aria-disabled:cursor-default aria-disabled:opacity-50",
        on ? "border-[var(--color-brand-strong)] bg-[var(--color-brand-strong)]" : "border-[var(--color-border-control)] bg-[var(--color-surface-hover)]",
      )}
    >
      <span className={cn("absolute top-1/2 size-4 -translate-y-1/2 rounded-full bg-white shadow transition-[left]", on ? "left-[19px]" : "left-[3px]")} />
    </button>
  );
}

export function Problem({ text }: { text: string }) {
  return text ? <p role="alert" className="rounded-lg border border-[var(--color-danger)]/40 bg-[var(--color-danger-soft)] px-3 py-2 text-[13px] text-[var(--color-danger)]"><Linked text={text} /></p> : null;
}

/** Before something is gone. */
export function Sure({ question, yes, no = "Keep it", busy, onYes, onNo }: { question: string; yes: string; no?: string; busy: boolean; onYes: () => void; onNo: () => void }) {
  return (
    <div role="alertdialog" aria-label={question} className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-[var(--color-ask-border)] bg-[var(--color-ask-bg)] px-3.5 py-2.5">
      <p className="min-w-0 flex-1 basis-56 text-[13.5px] leading-relaxed text-[var(--color-ask-fg)]">{question}</p>
      <span className="flex gap-1.5">
        <button type="button" autoFocus disabled={busy} onClick={onNo} className={button.plain}>{no}</button>
        <button type="button" disabled={busy} onClick={onYes} className={button.danger}>{yes}</button>
      </span>
    </div>
  );
}

export function Waiting({ lines = 3 }: { lines?: number }) {
  return (
    <div role="status" className="grid gap-2">
      <span className="sr-only">Loading</span>
      {Array.from({ length: lines }, (_, i) => <div key={i} className="h-11 animate-pulse rounded-xl bg-[var(--color-surface-hover)]" style={{ animationDelay: `${i * 90}ms` }} />)}
    </div>
  );
}
