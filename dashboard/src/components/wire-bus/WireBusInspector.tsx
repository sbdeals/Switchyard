import { useEffect, useId, useRef, useState } from "react";
import { Cable, Inbox, Loader2, RotateCcw, X } from "lucide-react";
import { PanelErrorBoundary } from "@/components/PanelErrorBoundary";
import { useDialogFocus } from "@/components/use-focus-trap";
import { apiFetch, ApiError } from "@/lib/api-client";
import type { RouterStatus } from "@/lib/compute-router/types";
import type { ProjectNode } from "@/lib/dokploy";
import { startLogPolling } from "@/lib/log-polling";
import type { DeadLetterEntry, DeliveryResult, WireTraceRecord } from "@/lib/wire-bus/types";
import { RouterStrip } from "./RouterStrip";
import { WireTraces } from "./WireTraces";

type TracePage = {
  traces: WireTraceRecord[];
  deadLetters: DeadLetterEntry[];
  summary: { total: number; pending: number; succeeded: number };
};
type Snapshot = { page: TracePage; router: RouterStatus };

export function WireBusInspector({ projects, selectedProjectId, onClose }: {
  projects: Pick<ProjectNode, "projectId" | "name">[];
  selectedProjectId: string | null;
  onClose: () => void;
}) {
  const titleId = useId();
  const dialogRef = useDialogFocus<HTMLElement>(onClose);
  const [selection, setSelection] = useState(selectedProjectId ?? projects[0]?.projectId);
  const project = projects.find((p) => p.projectId === selection);

  return (
    <div className="fixed inset-0 z-[70]">
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={onClose} />
      <aside
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="absolute inset-y-0 right-0 flex w-full max-w-3xl flex-col border-l border-border-strong bg-bg-elevated text-xs shadow-2xl"
      >
        <header className="flex flex-wrap items-center gap-3 border-b border-border-strong px-4 py-4 sm:px-6">
          <h2 id={titleId} className="mr-auto flex items-center gap-2 text-base font-semibold">
            <Cable className="size-5 text-brand" /> Wire Bus &amp; Privacy Router
          </h2>
          {projects.length > 0 && (
            <select
              aria-label="Wire project"
              value={project?.projectId ?? ""}
              onChange={(event) => setSelection(event.target.value)}
              className="max-w-56 rounded-lg border border-border-control bg-surface px-3 py-2 max-sm:order-last max-sm:w-full max-sm:max-w-none"
            >
              {!project && <option value="">Choose a project</option>}
              {projects.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
            </select>
          )}
          <button type="button" aria-label="Close wire inspector" onClick={onClose} className="rounded-lg p-2 text-fg-muted hover:bg-surface-hover hover:text-fg">
            <X className="size-4" />
          </button>
        </header>
        <PanelErrorBoundary key={project?.projectId} className="flex-1 overflow-y-auto overscroll-contain p-4 sm:p-6">
          {project ? <ProjectWires projectId={project.projectId} /> : (
            <p className="py-10 text-center text-fg-muted">
              {projects.length ? "Choose a project to inspect its wires." : "Create a project to start inspecting wires."}
            </p>
          )}
        </PanelErrorBoundary>
      </aside>
    </div>
  );
}

function ProjectWires({ projectId }: { projectId: string }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState("");
  const [replaying, setReplaying] = useState("");
  const [feedback, setFeedback] = useState("");
  const poller = useRef<ReturnType<typeof startLogPolling<Snapshot>> | null>(null);
  const replayRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    const query = new URLSearchParams({ projectId });
    const polling = startLogPolling<Snapshot>({
      intervalMs: 10_000,
      async load(signal) {
        const options = { cache: "no-store", signal } as const;
        const [page, router] = await Promise.all([
          apiFetch(`/api/wires/traces?${query}&limit=50`, options),
          apiFetch(`/api/compute-router/status?${query}`, options),
        ]);
        return { page: await page.json(), router: await router.json() };
      },
      onData(data) {
        setSnapshot(data);
        setReplaying("");
        setError("");
      },
      onError(reason) {
        // Discard the projection if a refresh can no longer authorize this project.
        setSnapshot(null);
        setReplaying("");
        setFeedback("");
        setError(reason instanceof ApiError && reason.status === 401 ? "Sign in again to inspect wires."
          : reason instanceof ApiError && reason.status === 403 ? "Access to this project was denied."
          : "Could not load wire data. Retrying in 10 seconds.");
      },
    });
    poller.current = polling;
    return () => {
      polling.close();
      poller.current = null;
      replayRequest.current?.abort();
    };
  }, [projectId]);

  async function replay(envelopeId: string) {
    if (replaying || replayRequest.current) return;
    const controller = new AbortController();
    replayRequest.current = controller;
    // Discard pre-replay snapshots. Resume with a fresh read of receipts and slots.
    poller.current?.setLive(false);
    setReplaying(envelopeId);
    setFeedback("");
    try {
      const response = await apiFetch(`/api/wires/dlq/${encodeURIComponent(envelopeId)}/replay`, {
        method: "POST", signal: controller.signal, cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId }),
      });
      const result: DeliveryResult = await response.json();
      const message = result.deadLetter?.status === "pending" ? `Still pending · ${result.deadLetter.code}`
        : result.duplicate || result.skipped ? "Already committed. Skipped the duplicate write."
        : result.committed ? "Replay completed. Committed once." : "Replay requested.";
      setFeedback(`${envelopeId} · ${message}`);
    } catch (reason) {
      if (reason instanceof ApiError && (reason.status === 401 || reason.status === 403)) {
        setSnapshot(null);
        setError("Replay denied. Check your session and project access.");
      } else if (reason instanceof ApiError && reason.status === 410) {
        setFeedback(`${envelopeId} · The replay window has expired.`);
      } else if (reason instanceof ApiError && reason.code === "HOP_LIMIT_REACHED") {
        setFeedback(`${envelopeId} · This trace has reached its transition limit. Replay is blocked.`);
      } else {
        setFeedback("Replay could not be confirmed. Check the latest trace before retrying.");
      }
    } finally {
      replayRequest.current = null;
      // Keep replay controls disabled until that read replaces the old queue.
      poller.current?.setLive(true);
    }
  }

  if (error) return (
    <p role="alert" className="py-6 text-center text-danger">
      {error} <button type="button" onClick={() => poller.current?.refresh()} className="underline">Retry</button>
    </p>
  );
  if (!snapshot) return (
    <p role="status" className="flex items-center justify-center gap-2 py-12 text-fg-muted">
      <Loader2 className="size-4 animate-spin" /> Loading wires…
    </p>
  );
  const { page, router } = snapshot;
  const pending = page.deadLetters.filter((entry) => entry.status === "pending");
  return (
    <div className="space-y-6">
      <RouterStrip projectId={projectId} router={router} />
      <section aria-label="Dead-letter queue">
        <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold">
          <Inbox className="size-4 text-fg-muted" /> Dead-letter queue (DLQ)
          <span className="rounded bg-surface-hover px-1.5 text-xs tabular-nums">{page.summary.pending}</span>
        </h3>
        <p role="status" className="mb-2 break-words text-fg-muted empty:hidden">{feedback}</p>
        {page.summary.pending > pending.length && <p className="mb-2 text-fg-muted">Showing the latest {pending.length} pending deliveries.</p>}
        {pending.length === 0 ? <p className="text-fg-muted">No pending dead letters.</p> : (
          <ul className="max-h-56 divide-y divide-border-strong overflow-y-auto rounded-xl border border-border-strong">
            {pending.map((entry) => (
              <li key={entry.envelopeId} className="flex flex-wrap items-center justify-between gap-3 p-3">
                <div className="min-w-0 space-y-1">
                  <p className="break-all font-mono text-danger">{entry.code}</p>
                  <p className="break-all">{entry.wireId} · {entry.envelopeId}</p>
                  <p className="text-fg-muted">
                    {entry.dataClass} · Attempt {entry.attempt} · <time dateTime={entry.failedAt}>{entry.failedAt.replace("T", " ")}</time>
                  </p>
                </div>
                <button
                  type="button"
                  disabled={!!replaying}
                  onClick={() => void replay(entry.envelopeId)}
                  aria-label={`Safe Replay for ${entry.envelopeId}`}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-brand-strong px-3 py-2 font-medium text-white hover:bg-brand-deep disabled:opacity-60"
                >
                  <RotateCcw className="size-3.5" /> {replaying === entry.envelopeId ? "Replaying…" : "Safe Replay"}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <WireTraces traces={page.traces} total={page.summary.total} succeeded={page.summary.succeeded} />
    </div>
  );
}
