import { useId, useState } from "react";
import { ChevronDown, Cloud, LockKeyhole, Route, Server } from "lucide-react";
import { cn } from "@/lib/utils";
import type { WireHopStatus, WireTraceHop, WireTraceRecord } from "@/lib/wire-bus/types";
import { safePreview } from "@/lib/wire-bus/validation";
import { failureCode } from "@/lib/wire-bus/transitions";

const statusColors: Record<WireHopStatus, string> = {
  queued: "bg-idle-soft text-idle",
  running: "bg-info-soft text-info",
  succeeded: "bg-ok-soft text-ok",
  failed: "bg-danger-soft text-danger",
  dead_lettered: "bg-danger-soft text-danger",
  replayed: "bg-violet-soft text-violet",
};

function Status({ status }: { status: WireHopStatus }) {
  return <span className={cn("rounded px-1.5 py-0.5 font-medium", statusColors[status])}>{status.replace("_", " ")}</span>;
}

function RoutingBadge({ hop }: { hop: WireTraceHop }) {
  if (!hop.locality || !hop.workerKind) return null;
  const Icon = hop.locality === "local" ? Server : Cloud;
  return (
    <span className="inline-flex items-center gap-1 rounded bg-surface-hover px-1.5 py-0.5 text-fg-muted">
      <Icon className="size-3" /> {hop.locality === "local" ? "Local" : "Cloud"} · {hop.workerKind}
    </span>
  );
}

export function WireTraces({ traces, total, succeeded }: { traces: WireTraceRecord[]; total: number; succeeded: number }) {
  const [expanded, setExpanded] = useState<string | null>(traces[0]?.envelope.id ?? null);
  const detailsId = useId();
  return (
    <section aria-label="Wire traces">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold"><Route className="size-4 text-fg-muted" /> Wire traces</h3>
        <span className="text-fg-muted">{traces.length} of {total} · {succeeded} succeeded · Updates every 10s</span>
      </div>
      {!traces.length && <p role="status" className="mt-3 text-fg-muted">No envelopes yet. New deliveries will appear here.</p>}
      <ul className="space-y-2">
        {traces.map((trace) => {
          const { envelope, status, hops } = trace;
          const open = expanded === envelope.id;
          const lastHop = hops.at(-1);
          return (
            <li key={envelope.id} className="rounded-xl border border-border-strong">
              <button
                type="button"
                aria-expanded={open}
                aria-controls={open ? detailsId : undefined}
                onClick={() => setExpanded(open ? null : envelope.id)}
                className="flex w-full items-center gap-2 rounded-xl bg-surface p-3 text-left hover:bg-surface-hover"
              >
                <span className="min-w-0 flex-1 space-y-2">
                  <span className="flex flex-wrap items-center gap-2">
                    <Status status={status} />
                    <span className="break-all text-sm font-medium">{trace.wireId}</span>
                    <span className="break-all text-fg-muted">{envelope.id}</span>
                    <time className="ml-auto text-fg-muted" dateTime={trace.updatedAt}>{trace.updatedAt.replace("T", " ")}</time>
                  </span>
                  <span className="flex flex-wrap items-center gap-2 text-fg-muted">
                    {envelope.dataClass}
                    {(envelope.dataClass === "restricted-pii" || envelope.dataClass === "private") && (
                      <span className="inline-flex items-center gap-1 rounded bg-ok-soft px-1.5 py-0.5 text-ok">
                        <LockKeyhole className="size-3" /> Local-Only Enforced
                      </span>
                    )}
                    {lastHop && <RoutingBadge hop={lastHop} />}
                    <span>{hops.length} transitions</span>
                  </span>
                </span>
                <ChevronDown className={cn("size-4 shrink-0 text-fg-muted", open && "rotate-180")} />
              </button>
              {open && <div id={detailsId}><TraceDetail trace={trace} /></div>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function TraceDetail({ trace }: { trace: WireTraceRecord }) {
  const { envelope, hops } = trace;
  const { redaction, provenance } = envelope;
  return (
    <div className="space-y-4 p-4">
      <div className="space-y-1 break-all">
        <p>{provenance.sourceNodeId} → {trace.targetNodeId} · {envelope.schema} · {envelope.graphRevision}</p>
        <p className="font-mono text-fg-muted">traceId {envelope.traceId}</p>
      </div>
      <ol aria-label="Hop timeline" className="ml-1 border-l border-border-strong">
        {hops.map((hop, index) => (
          <li key={index} className="relative space-y-1 pb-3 pl-4 last:pb-0">
            <span className="absolute top-1.5 -left-1 size-2 rounded-full bg-brand" />
            <div className="flex flex-wrap items-center gap-2">
              <Status status={hop.status} />
              <RoutingBadge hop={hop} />
              {hop.code && <span className="break-all font-mono text-danger">{failureCode(hop.code)}</span>}
              {hop.effect && <span>Write {hop.effect}</span>}
              {hop.budgetCostMicroUsd !== undefined && <span>{hop.budgetCostMicroUsd} µUSD</span>}
            </div>
            <p className="text-fg-muted">
              Attempt {hop.attempt} · <time dateTime={hop.at}>{hop.at.replace("T", " ")}</time>
              {hop.durationMs !== undefined && ` · ${hop.durationMs} ms`}
            </p>
            <p className="break-all font-mono text-fg-muted">
              spanId {hop.spanId}
              {hop.replayOfSpanId && ` · replay of ${hop.replayOfSpanId}`}
              {hop.workerId && ` · ${hop.workerId}`}
            </p>
          </li>
        ))}
      </ol>
      {safePreview(envelope) ? <div>
        <h4 className="mb-2 flex flex-wrap items-center justify-between gap-2 font-semibold">
          Redacted Payload Preview
          <span className="rounded bg-violet-soft px-1.5 py-0.5 font-mono font-normal text-violet">trust: {provenance.trust}</span>
        </h4>
        <pre tabIndex={0} aria-label="Redacted payload" className="max-h-56 overflow-auto rounded-lg bg-code-bg p-3 font-mono">{JSON.stringify(envelope.payload, null, 2)}</pre>
        <h4 className="mt-3 font-medium">Redaction manifest · {redaction.policyRevision}</h4>
        <dl tabIndex={0} aria-label="Redaction manifest" className="mt-2 grid max-h-44 grid-cols-[auto_1fr] gap-x-4 gap-y-1 overflow-auto text-fg-muted">
          {(["masked", "omitted"] as const).map((type) => (
            <div key={type} className="contents">
              <dt>{type} ({redaction[type].length})</dt>
              <dd className="min-w-0 break-all font-mono">
                {redaction[type].length ? redaction[type].map((path) => <div key={path}>{path || "(root)"}</div>) : "—"}
              </dd>
            </div>
          ))}
        </dl>
      </div> : <p role="alert">Redacted payload preview unavailable.</p>}
    </div>
  );
}
