import { ChevronRight, Network, RefreshCw, ShieldCheck } from "lucide-react";
import type { UnifiedContextSnapshot } from "@/lib/context-graph/types";

const rawFields = ["env", "buildArgs", "buildSecrets", "detail", "secrets", "environment", "project"];

/** The badge verifies only the shape contract, never the content of a credential. */
export function hasMaskedVariables(graph: UnifiedContextSnapshot): boolean {
  return !rawFields.some((field) => field in graph) && graph.services.every((service) =>
    service.trust === "data-only" && !rawFields.some((field) => field in service) && service.envShape.every((shape) =>
    Object.keys(shape).every((key) => ["key", "scope", "isPresent", "isSecretLikely", "maskedPreview"].includes(key))
    && typeof shape.key === "string" && /^[\w.-]{1,256}$/.test(shape.key)
    && ["service", "environment", "project"].includes(shape.scope)
    && typeof shape.isPresent === "boolean" && typeof shape.isSecretLikely === "boolean"
    && shape.maskedPreview === (shape.isPresent ? "[REDACTED]" : "[EMPTY]")));
}

export function ContextGraphSummary({ graph, disabled, onRefresh }: {
  graph: UnifiedContextSnapshot;
  disabled: boolean;
  onRefresh: () => void;
}) {
  const pending = graph.pendingChanges.count;
  return (
    <div className="relative rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-surface)] text-xs">
      <details className="group">
        <summary tabIndex={0} className="cursor-pointer list-none rounded-xl py-3 pr-14 pl-3">
          <span className="flex flex-wrap items-center gap-2">
            <ChevronRight aria-hidden className="size-3.5 transition-transform group-open:rotate-90" />
            <Network aria-hidden className="size-4 text-[var(--color-brand)]" />
            <strong className="font-medium">Live Context Graph</strong>
            <code className="text-[var(--color-fg-muted)]" title={graph.graphRevision}>
              {graph.graphRevision.replace(/^sha256:/, "").slice(0, 10)}
            </code>
          </span>
          <span className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[var(--color-fg-muted)]">
            <span>{graph.services.length} {graph.services.length === 1 ? "service" : "services"}</span>
            <span>{graph.edges.length} {graph.edges.length === 1 ? "edge" : "edges"}</span>
            <span className="rounded-full bg-[var(--color-bg-elevated)] px-2 py-0.5">
              {pending === null ? "Pending changes unavailable" : `${pending} pending ${pending === 1 ? "change" : "changes"}`}
            </span>
            {hasMaskedVariables(graph) && (
              <span className="inline-flex items-center gap-1 text-[var(--color-ok)]" title={graph.policyRevision}>
                <ShieldCheck aria-hidden className="size-3.5" /> Env redaction verified
              </span>
            )}
          </span>
        </summary>
        <div className="space-y-2 border-t border-[var(--color-border-strong)] p-3">
          <p className="text-[var(--color-fg-muted)]">
            Updated <time dateTime={graph.asOf}>{new Date(graph.asOf).toLocaleString()}</time>
          </p>
          <p>Revision <code className="break-all text-[var(--color-fg-muted)]">{graph.graphRevision}</code></p>
          <ul aria-label="Service health" className="max-h-40 space-y-1.5 overflow-y-auto">
            {graph.services.map((service) => (
              <li key={service.serviceId} className="flex flex-wrap items-baseline justify-between gap-2">
                <bdi className="break-all">{service.name}</bdi>
                <span className="shrink-0 text-[var(--color-fg-muted)]">{service.kind} · {service.health}</span>
              </li>
            ))}
          </ul>
        </div>
      </details>
      <button
        type="button"
        aria-label="Refresh context graph"
        title="Refresh context graph and sessions"
        onClick={onRefresh}
        disabled={disabled}
        className="absolute top-1 right-1 grid size-10 place-items-center rounded-lg hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
      >
        <RefreshCw className="size-4" />
      </button>
    </div>
  );
}
