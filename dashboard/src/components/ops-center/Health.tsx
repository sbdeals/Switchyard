import { useId } from "react";
import Link from "next/link";
import { CircleAlert, CircleCheck, CircleX, LayoutGrid } from "lucide-react";
import { useDialogFocus } from "@/components/use-focus-trap";
import type { AuditEntry, Health, HealthCard, PlaybookOption } from "@/lib/ops-center/model";

const states = {
  all: { label: "All services", icon: LayoutGrid, color: "text-[var(--color-violet)]" },
  red: { label: "Urgent", icon: CircleX, color: "text-[var(--color-danger)]" },
  amber: { label: "To review", icon: CircleAlert, color: "text-[var(--color-warn)]" },
  green: { label: "Working", icon: CircleCheck, color: "text-[var(--color-ok)]" },
};

export type Filter = Health | "all";

export function HealthFilters({ cards, filter, onSelect }: {
  cards: HealthCard[];
  filter: Filter;
  onSelect: (value: Filter) => void;
}) {
  return (
    <div role="group" aria-label="Filter services by health" className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      {(["all", "red", "amber", "green"] as const).map((value) => {
        const { label, color, icon: Icon } = states[value];
        const count = value === "all" ? cards.length : cards.filter((card) => card.health === value).length;
        return (
          <button key={value} type="button" aria-pressed={filter === value} onClick={() => onSelect(value)}
            className="flex cursor-pointer flex-wrap items-center gap-2 rounded-xl border border-[var(--color-border-control)] bg-[var(--color-bg-elevated)] px-4 py-3 text-sm font-medium hover:bg-[var(--color-surface-hover)] aria-pressed:border-[var(--color-violet)] aria-pressed:bg-[var(--color-violet-soft)] aria-pressed:ring-1 aria-pressed:ring-[var(--color-violet)]">
            <Icon aria-hidden="true" className={`size-5 ${color}`} />
            {label} <span className="ml-auto text-xl font-semibold tabular-nums">{count}</span>
          </button>
        );
      })}
    </div>
  );
}

const measure = (value: number | null, unit = "%") =>
  value === null ? "Unknown" : `${Number(value.toFixed(3))}${unit}`;

export function ServiceHealth({ card, busy, onPreview }: {
  card: HealthCard;
  busy: boolean;
  onPreview: (option: PlaybookOption) => void;
}) {
  const heading = useId();
  const { label, color, icon: Icon } = states[card.health];
  return (
    <article aria-labelledby={heading} className="sy-card space-y-3 text-sm [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={heading} className="text-base font-semibold">
          <Link href={`/?service=${encodeURIComponent(card.serviceId)}`} prefetch={false} className="underline decoration-[var(--color-border-control)] underline-offset-4">{card.name}</Link>
        </h3>
        <span className={`inline-flex items-center gap-1.5 font-medium ${color}`}>
          <Icon className="size-4" aria-hidden="true" />
          {card.status === label ? label : `${label} · ${card.status}`}
        </span>
      </div>
      <div className="space-y-1">
        <p>{card.cause}</p>
        <p className="sy-muted">{card.nextStep}</p>
      </div>
      <dl className="grid grid-cols-1 gap-2 rounded-lg bg-[var(--color-surface)] p-3 sm:grid-cols-3">
        {[
          ["Checks passed", measure(card.uptimePct)],
          ["Response time", measure(card.latencyMs, " ms")],
          ["Failed requests", measure(card.errorPct)],
        ].map(([name, value]) => (
          <div key={name}>
            <dt className="sy-muted text-xs">{name}</dt>
            <dd className="font-semibold tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <details className="sy-muted">
        <summary className="w-fit cursor-pointer">How we measured this</summary>
        <p className="mt-2">We saw {card.checks} site checks and {card.requests} requests in the last 24 hours.
          Response time shows how long 95% of requests took in the slowest interval, or uses site checks when traffic data is missing.</p>
        <p className="mt-1">Memory used {measure(card.memoryPct)} · Processor use {measure(card.cpuPct)}</p>
      </details>
      {card.playbooks.length > 0 && (
        <div role="group" aria-label={`Preview actions for ${card.name}`} className="flex flex-wrap gap-2">
          {card.playbooks.map((option) => (
            <button key={option.id} type="button" className="sy-button" aria-haspopup="dialog"
              aria-label={`Preview ${option.label} for ${card.name}`} aria-disabled={busy}
              onClick={() => { if (!busy) onPreview(option); }}>
              {option.label}
            </button>
          ))}
        </div>
      )}
    </article>
  );
}

export interface Preview {
  serviceId: string;
  name: string;
  option: PlaybookOption;
  message: string;
}

export function PlaybookDialog({ preview, busy, onCancel, onConfirm }: {
  preview: Preview;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const title = useId();
  const message = useId();
  const ref = useDialogFocus<HTMLDivElement>(onCancel);
  return (
    <div className="sy-overlay fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={title} aria-describedby={message}
        className="sy-card sy-enter max-h-[85vh] w-full max-w-md space-y-4 overflow-y-auto text-sm shadow-2xl [overflow-wrap:anywhere]">
        <h2 id={title} className="text-base font-semibold">{preview.option.label} for {preview.name}</h2>
        <div id={message} className="space-y-2">
          <p className="sy-muted">Service ID <code>{preview.serviceId}</code></p>
          <p>{preview.message}</p>
        </div>
        <p role="status">{busy ? "Sending your request. Closing this window will not cancel it." : "Dry run complete. No changes have been made."}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="sy-button" data-autofocus onClick={onCancel}>{busy ? "Close" : "Cancel"}</button>
          <button type="button" className="sy-primary" aria-disabled={busy} onClick={() => { if (!busy) onConfirm(); }}>Confirm {preview.option.label}</button>
        </div>
      </div>
    </div>
  );
}

const actions = { restart: "Restart", "flush-cache": "Skip build cache", rollback: "Restore version", memory: "Memory suggestion" };
export function ActionHistory({ cards, audit }: { cards: HealthCard[]; audit: AuditEntry[] }) {
  return (
    <section aria-label="Recent actions" className="sy-card space-y-3 text-sm">
      <h2 className="text-base font-semibold">Recent actions</h2>
      {!audit.length && <p className="sy-muted">Your previews and confirmed actions will appear here.</p>}
      <ul tabIndex={audit.length ? 0 : undefined} aria-label="Action history" className="max-h-72 space-y-3 overflow-y-auto">
        {audit.map((entry) => (
          <li key={entry.id} className="flex flex-wrap items-center justify-between gap-2 [overflow-wrap:anywhere]">
            <span>{cards.find((card) => card.serviceId === entry.serviceId)?.name ?? "Service"} · {actions[entry.playbook]} · {entry.outcome}</span>
            <time dateTime={entry.at} className="sy-muted text-xs">{new Date(entry.at).toLocaleString()}</time>
          </li>
        ))}
      </ul>
    </section>
  );
}
