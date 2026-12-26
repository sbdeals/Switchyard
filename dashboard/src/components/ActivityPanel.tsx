"use client";

import { useEffect, useId, useState } from "react";
import { Activity, ArrowUpRight, Clock, Loader2, Search, X } from "lucide-react";
import type { ProjectNode } from "@/lib/dokploy";
import {
  ACTIVITY_STATUSES,
  filterActivity,
  formatActivityDuration,
  formatActivityTime,
  type ActivityEntry,
  type ActivityStatus,
} from "@/lib/activity";
import { watchActivity } from "@/lib/activity-feed";
import { useDialogFocus } from "@/components/use-focus-trap";

const STATUS_COLORS: Record<ActivityStatus, string> = {
  queued: "var(--color-idle)",
  running: "var(--color-warn)",
  done: "var(--color-ok)",
  error: "var(--color-danger)",
  cancelled: "var(--color-fg-subtle)",
};

/** Mounted only while open, so closing always stops requests and timers. */
export function ActivityPanel({
  projects,
  onClose,
  onSelect,
}: {
  projects: ProjectNode[];
  onClose: () => void;
  onSelect: (entry: ActivityEntry) => void;
}) {
  const [entries, setEntries] = useState<ActivityEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [projectId, setProjectId] = useState("");
  const [serviceId, setServiceId] = useState("");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<ActivityStatus | "all">("all");
  const titleId = useId();
  const dialogRef = useDialogFocus<HTMLElement>(onClose);

  useEffect(() => watchActivity((next) => {
    setEntries(next);
    setError(null);
  }, setError), []);

  const visible = filterActivity(entries ?? [], { projectId, serviceId, status, query });
  // Include projects discovered by a refresh since the workspace was loaded.
  const projectNames = new Map(projects.map((p) => [p.projectId, p.name]));
  const serviceNames = new Map<string, string>();
  for (const entry of entries ?? []) {
    projectNames.set(entry.projectId, entry.projectName);
    if ((!projectId || projectId === entry.projectId) && !serviceNames.has(entry.serviceId)) {
      const location = projectId ? entry.environmentName : `${entry.projectName} / ${entry.environmentName}`;
      serviceNames.set(entry.serviceId, `${entry.serviceName} · ${location}`);
    }
  }
  const selectClass = "min-w-0 flex-1 rounded-full border border-[var(--color-border-control)] bg-[var(--color-surface)] px-2 py-1.5 text-xs";

  return (
    <div className="fixed inset-0 z-[70]">
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={onClose} />
      <aside
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="absolute inset-y-0 right-0 flex w-full max-w-2xl flex-col border-l border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] shadow-2xl"
      >
        <header className="border-b border-[var(--color-border)] px-6 py-5">
          <div className="flex items-center justify-between gap-3">
            <h2 id={titleId} className="flex items-center gap-2 text-base font-semibold">
              <Activity className="size-4 text-[var(--color-brand)]" /> Activity
            </h2>
            <button
              onClick={onClose}
              aria-label="Close activity"
              className="rounded-md p-1 text-[var(--color-fg-subtle)] hover:bg-[var(--color-surface)] hover:text-[var(--color-fg)]"
            >
              <X className="size-4" />
            </button>
          </div>
          <p className="mt-1.5 text-xs text-[var(--color-fg-muted)]">
            Recent deployments across your services. Refreshes every 10 seconds while open.
          </p>
        </header>
        <div className="space-y-2 border-b border-[var(--color-border)] px-4 py-3 sm:px-6">
          <div className="flex flex-wrap items-center gap-2">
            <label className="relative w-full sm:w-2/5">
              <Search aria-hidden="true" className="absolute left-3 top-2 size-3.5 text-[var(--color-fg-muted)]" />
              <input
                data-autofocus
                type="search"
                aria-label="Search activity"
                placeholder="Search activity…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="w-full rounded-full border border-[var(--color-border-control)] bg-[var(--color-surface)] py-1.5 pl-8 pr-2 text-xs"
              />
            </label>
            <select
              aria-label="Project"
              value={projectId}
              onChange={(e) => { setProjectId(e.target.value); setServiceId(""); }}
              className={selectClass}
            >
              <option value="">All projects</option>
              {Array.from(projectNames, ([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
            <select
              aria-label="Service"
              value={serviceId}
              onChange={(e) => setServiceId(e.target.value)}
              className={selectClass}
            >
              <option value="">All services</option>
              {serviceId && !serviceNames.has(serviceId) && <option value={serviceId}>Selected service</option>}
              {Array.from(serviceNames, ([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          </div>
          <div role="group" aria-label="Deployment status" className="flex flex-wrap gap-1">
            {(["all", ...ACTIVITY_STATUSES] as const).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={status === value}
                onClick={() => setStatus(value)}
                className="inline-flex items-center gap-1.5 rounded-full px-2 py-1.5 text-xs capitalize text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)] aria-pressed:bg-[var(--color-brand-soft)] aria-pressed:text-[var(--color-brand)]"
              >
                {value !== "all" && <span aria-hidden className="size-1.5 rounded-full" style={{ backgroundColor: STATUS_COLORS[value] }} />}
                {value}
              </button>
            ))}
          </div>
        </div>

        {error && <p role="alert" className="border-b border-[var(--color-border)] px-6 py-3 text-xs text-[var(--color-danger)]">{error}</p>}
        <div className="flex-1 overflow-y-auto px-4 py-3">
          {entries === null && !error ? (
            <p role="status" className="flex items-center justify-center gap-2 py-12 text-sm text-[var(--color-fg-muted)]">
              <Loader2 className="size-4 animate-spin" /> Loading activity…
            </p>
          ) : entries !== null && visible.length === 0 ? (
            <p className="py-12 text-center text-sm text-[var(--color-fg-muted)]">
              {entries.length === 0 ? "No deployments yet." : "No deployments match these filters."}
            </p>
          ) : (
            <ul className="space-y-2" aria-label="Recent deployments">
              {visible.map((entry) => (
                <li key={`${entry.serviceId}:${entry.deploymentId}`}>
                  <button
                    onClick={() => onSelect(entry)}
                    className="group flex w-full gap-3 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-4 text-left transition-colors hover:border-[var(--color-border-strong)] hover:bg-[var(--color-surface-hover)]"
                  >
                    <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full" style={{ backgroundColor: STATUS_COLORS[entry.status] }} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-3">
                        <span className="truncate text-sm font-medium">{entry.serviceName}</span>
                        <span className="shrink-0 text-xs capitalize" style={{ color: STATUS_COLORS[entry.status] }}>{entry.status}</span>
                      </div>
                      <p className="mt-1 truncate text-xs text-[var(--color-fg-muted)]">{entry.projectName} / {entry.environmentName}</p>
                      <p className="mt-2 truncate text-sm" title={entry.title}>{entry.title}</p>
                      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-[var(--color-fg-subtle)]">
                        <time dateTime={entry.startedAt ?? undefined} title={entry.startedAt ? new Date(entry.startedAt).toLocaleString() : "Start time unavailable"}>
                          {formatActivityTime(entry.startedAt)}
                        </time>
                        <span className="inline-flex items-center gap-1" title="Deployment duration">
                          <Clock className="size-3" /> {formatActivityDuration(entry)}
                        </span>
                        <span className="ml-auto inline-flex items-center gap-1 group-hover:text-[var(--color-fg)]">
                          View deploys <ArrowUpRight className="size-3" />
                        </span>
                      </div>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        {entries !== null && (
          <p className="border-t border-[var(--color-border)] px-6 py-3 text-xs text-[var(--color-fg-subtle)]">
            {visible.length} {visible.length === 1 ? "deployment" : "deployments"} · Newest first
          </p>
        )}
      </aside>
    </div>
  );
}
