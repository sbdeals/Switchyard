"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { Rocket } from "lucide-react";
import type { Service } from "@/lib/dokploy";
import { appLifecycleAction, composeLifecycleAction } from "@/lib/client-actions";
import { resolveServiceState } from "@/lib/service-meta";
import { cn } from "@/lib/utils";

const focusClass = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand)]";

/** Saved changes remain visible until the server observes a completed deploy job. */
export function PendingChangesBanner({ service, compact = false, className }: {
  service: Service;
  compact?: boolean;
  className?: string;
}) {
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ scope: string; message: string } | null>(null);
  const [requested, setRequested] = useState<{ scope: string; snapshot: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const submitting = useRef(false);
  const changes = service.pendingChanges;
  const scope = JSON.stringify([service.kind, service.id, changes?.revision]);
  const snapshot = JSON.stringify([
    service.status,
    service.deployments?.map(({ deploymentId, status }) => [deploymentId, status]),
  ]);
  const state = resolveServiceState(service.status, service.runtime, service);
  const deploying = state === "deploying";
  const queued = state === "queued" || (requested?.scope === scope && requested.snapshot === snapshot);
  const busy = pending || deploying || queued || !!service.pendingAction;

  // The action can return before Dokploy exposes its queue entry. Bridge that
  // polling gap, but allow retry if a host never provides deployment history.
  useEffect(() => {
    if (!requested) return;
    const timer = setTimeout(() => setRequested(null), 30_000);
    return () => clearTimeout(timer);
  }, [requested]);

  if (changes?.unavailable) {
    return (
      <p role="status" className={cn("rounded-lg bg-amber-500/10 p-3 text-xs text-amber-500", className)}>
        Pending changes unavailable. Check dashboard data storage.
      </p>
    );
  }
  if (!changes || changes.count <= 0) return null;
  const collapsed = dismissed === scope;
  const error = failure?.scope === scope ? failure.message : null;
  const label = `${changes.count} ${changes.count === 1 ? "change" : "changes"} not deployed`;

  function deploy() {
    if (busy || submitting.current) return;
    submitting.current = true;
    setFailure(null);
    startTransition(async () => {
      try {
        const result = service.kind === "compose"
          ? await composeLifecycleAction(service.id, "deploy")
          : await appLifecycleAction(service.id, "deploy");
        if (result.ok) setRequested({ scope, snapshot });
        else setFailure({ scope, message: result.error });
      } catch {
        setFailure({ scope, message: "Could not deploy changes. Try again." });
      } finally {
        submitting.current = false;
      }
    });
  }

  return (
    <div
      className={cn("nodrag nopan nokey relative z-10 rounded-lg border border-[var(--color-brand)]/30 bg-[var(--color-brand)]/10 p-3", className)}
      role="group"
      aria-label={`Saved changes for ${service.name}`}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status" className="text-xs font-medium text-[var(--color-fg)]">{label}</p>
        {collapsed ? (
          <button
            type="button"
            aria-expanded={false}
            onClick={() => setDismissed(null)}
            className={cn("rounded-sm text-xs font-medium text-[var(--color-brand)] hover:underline", focusClass)}
          >
            Show
          </button>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={deploy}
              disabled={busy}
              className={cn("inline-flex items-center gap-1.5 rounded-md bg-[var(--color-brand-strong)] px-2.5 py-1.5 text-xs font-medium text-white hover:bg-[var(--color-brand-deep)] disabled:opacity-50", focusClass)}
            >
              <Rocket className="size-3.5" aria-hidden="true" />
              {pending ? "Requesting deploy…" : deploying ? "Deploying…" : queued ? "Deployment queued…" : "Deploy changes"}
            </button>
            <button
              type="button"
              onClick={() => setDismissed(scope)}
              disabled={busy}
              className={cn("rounded-sm text-xs text-[var(--color-fg-muted)] hover:text-[var(--color-fg)] disabled:opacity-50", focusClass)}
            >
              Later
            </button>
          </div>
        )}
      </div>
      {!compact && !collapsed && <p className="mt-1.5 text-xs text-[var(--color-fg-muted)]">Changes remain pending until the deploy job completes. Check service status to confirm startup.</p>}
      {error && <p role="alert" className="mt-2 text-xs text-[var(--color-danger)]">{error}</p>}
    </div>
  );
}
