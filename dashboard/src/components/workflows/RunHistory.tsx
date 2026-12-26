import { useEffect, useState } from "react";
import { Activity } from "lucide-react";
import { ApiError, apiFetch } from "@/lib/api-client";
import type { WorkflowRun } from "@/lib/workflows/types";

export function RunTrace({ run }: { run: WorkflowRun }) {
  return (
    <ol aria-label="Step trace" className="mt-3 space-y-2">
      {run.steps.map(step => (
        <li key={step.path} className="rounded-lg border border-border-strong bg-bg-elevated p-3">
          <div className="flex flex-wrap gap-2">
            <strong className="mr-auto break-all">{step.path} · {step.type}</strong>
            <span className={step.status === "failed" ? "text-danger" : "text-fg"}>{step.status}</span>
            <span className="sy-muted">{step.durationMs} ms</span>
          </div>
          <p className="sy-muted">{step.detail}</p>
        </li>
      ))}
    </ol>
  );
}

export function RunHistory({ workflowId, refresh, onAccessLost }: {
  workflowId: string;
  refresh?: string;
  onAccessLost?: (status: number) => void;
}) {
  const [history, setHistory] = useState<WorkflowRun[]>();
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const response = await apiFetch(`/api/workflows/${workflowId}/runs`, { signal, cache: "no-store", redirect: "error" });
        const runs: WorkflowRun[] = await response.json();
        if (!signal.aborted) {
          setHistory(runs);
          setOffline(false);
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
          setHistory(undefined);
          onAccessLost?.(error.status);
          return;
        }
        setOffline(true);
      }
      if (!signal.aborted) timer = setTimeout(poll, 5000);
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [workflowId, refresh, onAccessLost]);
  const latest = history?.[0];
  return (
    <section className="sy-card space-y-3" aria-label="Live run history">
      <h2 className="flex items-center gap-2 font-semibold"><Activity size={18} aria-hidden /> Run history</h2>
      <p className="sy-muted" role="status">{offline ? "History unavailable. Retrying shortly."
        : !history ? "Loading runs…" : latest
          ? `Latest ${latest.dryRun ? "dry" : "live"} run at ${new Date(latest.startedAt).toLocaleString()} is ${latest.status}.`
          : "No runs yet."}</p>
      {latest && <p className="sy-muted">Updates every five seconds. Input values are hidden.</p>}
      {history?.map(run => (
        <details key={run.id} className="border-t border-border-strong pt-2">
          <summary className="cursor-pointer">
            {run.dryRun ? "Dry run" : "Live"} · {run.status} · {run.durationMs} ms
            <time dateTime={run.startedAt} className="sy-muted block">{new Date(run.startedAt).toLocaleString()}</time>
          </summary>
          <RunTrace run={run} />
        </details>
      ))}
    </section>
  );
}
