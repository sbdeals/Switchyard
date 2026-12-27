import { useEffect, useRef, useState } from "react";
import { Inbox, Loader2, RotateCcw } from "lucide-react";
import { apiFetch, ApiError } from "@/lib/api-client";
import { workerRef } from "@/lib/compute-router/policy";
import type { RouterStatus } from "@/lib/compute-router/types";
import { startLogPolling } from "@/lib/log-polling";
import { failureCode } from "@/lib/wire-bus/transitions";
import type { DeadLetterEntry, DeliveryResult, WireTraceRecord } from "@/lib/wire-bus/types";
import { isDataClass, isTimestamp, isWireId, safeTrace } from "@/lib/wire-bus/validation";
import { RouterStrip } from "./RouterStrip";
import { WireTraces } from "./WireTraces";

type TracePage = {
  traces: WireTraceRecord[];
  deadLetters: Pick<DeadLetterEntry, "envelopeId" | "wireId" | "dataClass" | "attempt" | "failedAt" | "code" | "status">[];
  summary: { total: number; pending: number; succeeded: number };
};
type Snapshot = { page: TracePage; router: RouterStatus };

export async function loadSnapshot(projectId: string, signal: AbortSignal): Promise<Snapshot> {
  const query = new URLSearchParams({ projectId });
  // One failed read invalidates the entire refresh. Abort the other read to
  // avoid overlapping requests during a retry or project change.
  const pair = new AbortController();
  const options = { cache: "no-store", signal: AbortSignal.any([signal, pair.signal, AbortSignal.timeout(30_000)]) } as const;
  try {
    const [page, router]: [TracePage, RouterStatus] = await Promise.all([
      apiFetch(`/api/wires/traces?${query}&limit=50`, options).then(response => response.json()),
      apiFetch(`/api/compute-router/status?${query}`, options).then(response => response.json()),
    ]);
    if (!page.traces.every(trace => trace.envelope.scope.projectId === projectId
        && trace.envelope.scope.tenantId === projectId && safeTrace(trace))) {
      throw new Error("Invalid wire snapshot.");
    }
    router.workers.forEach(workerRef);
    const deadLetters = page.deadLetters.map(({ envelopeId, wireId, dataClass, attempt, failedAt, code, status }) => {
      if (!isWireId(envelopeId) || !isWireId(wireId) || !isDataClass(dataClass) ||
          !Number.isSafeInteger(attempt) || !isTimestamp(failedAt)) throw new Error("Invalid dead letter.");
      return { envelopeId, wireId, dataClass, attempt, failedAt, code: failureCode(code), status };
    });
    return { page: { ...page, deadLetters }, router };
  } catch (error) {
    pair.abort();
    throw error;
  }
}

export function ProjectWires({ projectId, initialPreview }: { projectId: string; initialPreview?: boolean }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState("");
  const [replaying, setReplaying] = useState("");
  const [feedback, setFeedback] = useState("");
  const poller = useRef<ReturnType<typeof startLogPolling<Snapshot>> | null>(null);
  const replayRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    const polling = startLogPolling<Snapshot>({
      intervalMs: 10_000,
      load: signal => loadSnapshot(projectId, signal),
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

  function accessDenied() {
    poller.current?.setLive(false);
    setSnapshot(null);
    setFeedback("");
    setError("Access denied. Check your session and project access.");
    if (!replayRequest.current) poller.current?.setLive(true);
  }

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
        method: "POST", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]), cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId }),
      });
      const result: DeliveryResult = await response.json();
      // Feedback can outlive a change to environment grants. Keep identifiers
      // exclusively in the rows returned by the latest authorized refresh.
      const message = result.deadLetter?.status === "pending" ? `Still pending · ${failureCode(result.deadLetter.code)}`
        : result.duplicate || result.skipped ? "Already committed. Skipped the duplicate write."
        : result.committed ? "Replay completed. Committed once." : "Replay requested.";
      setFeedback(message);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (reason instanceof ApiError && (reason.status === 401 || reason.status === 403)) {
        accessDenied();
      } else if (reason instanceof ApiError && reason.status === 410) {
        setFeedback("The replay window has expired.");
      } else if (reason instanceof ApiError && reason.code === "HOP_LIMIT_REACHED") {
        setFeedback("This trace has reached its transition limit. Replay is blocked.");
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
      <Loader2 className="size-4 motion-safe:animate-spin" /> Loading wires…
    </p>
  );
  const { page, router } = snapshot;
  const pending = page.deadLetters.filter((entry) => entry.status === "pending");
  return (
    <div className="space-y-6">
      <RouterStrip projectId={projectId} router={router} initialPreview={initialPreview} onAccessDenied={accessDenied} />
      <section aria-label="Dead-letter queue">
        <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold">
          <Inbox className="size-4 text-fg-muted" /> Failed deliveries · Dead-letter queue (DLQ)
          <span className="rounded bg-surface-hover px-1.5 text-xs tabular-nums">{page.summary.pending}</span>
        </h3>
        <p role="status" className="mb-2 break-words text-fg-muted">{feedback || (replaying && "Replaying delivery…")}</p>
        {page.summary.pending > pending.length && <p className="mb-2 text-fg-muted">Showing the latest {pending.length} pending deliveries.</p>}
        {pending.length === 0 ? <p className="text-fg-muted">No pending dead letters. Deliveries that need review will appear here.</p> : (
          <ul tabIndex={0} aria-label="Pending deliveries" className="max-h-56 divide-y divide-border-strong overflow-y-auto rounded-xl border border-border-strong">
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
