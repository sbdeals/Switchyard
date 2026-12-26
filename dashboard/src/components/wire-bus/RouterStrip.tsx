import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Cpu, LockKeyhole, SlidersHorizontal } from "lucide-react";
import { AiPlanner } from "@/components/AiPlanner";
import { useDensity } from "@/components/platform/Density";
import { DEFAULT_AI_PLAN, type AiPlan, type PrivacyTier } from "@/lib/ai-nodes/catalog";
import { apiFetch, ApiError } from "@/lib/api-client";
import { allowsCloud, isMicroUsd, workerRef } from "@/lib/compute-router/policy";
import type { RouterStatus, RoutePreview, WorkerKind } from "@/lib/compute-router/types";
import type { DataClassification } from "@/lib/wire-bus/types";
import { isDataClass } from "@/lib/wire-bus/validation";

const field = "mt-1 block w-full rounded-lg border border-border-control bg-bg-elevated p-2 text-fg";
const dataLabels = {
  "restricted-pii": "Sensitive personal data",
  private: "Private data",
  internal: "Internal business data",
  public: "Public data",
} satisfies Record<DataClassification, string>;

type PreviewProps = { projectId: string; onAccessDenied?: () => void };

export function RouterStrip({ projectId, router, initialPreview = false, onAccessDenied }: PreviewProps & {
  router: RouterStatus;
  initialPreview?: boolean;
}) {
  const previewId = useId();
  const simple = useDensity().mode === "simple";
  const [open, setOpen] = useState(initialPreview);
  const { budget, workers, policy } = router;
  const { budgetMicroUsd, spentMicroUsd, reservedMicroUsd, remainingMicroUsd } = budget;
  const percent = (amount: number) => budgetMicroUsd ? `${amount / budgetMicroUsd * 100}%` : "0%";

  return (
    <section aria-label="Compute Router Status" className="space-y-3 rounded-xl border border-border-strong bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold"><Cpu className="size-4 text-brand" /> Compute Router</h3>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? previewId : undefined}
          onClick={() => setOpen(!open)}
          className="inline-flex items-center gap-1.5 rounded-md border border-border-strong px-2.5 py-2 font-medium hover:bg-surface-hover"
        >
          <SlidersHorizontal className="size-3.5" /> Policy preview
        </button>
      </div>
      <p className="flex items-center gap-1.5 text-ok">
        <LockKeyhole className="size-3.5" /> Local only · {policy.localOnly.map(value =>
          simple ? dataLabels[value].toLowerCase() : value).join(" and ")}
      </p>
      <ul className="grid gap-2 sm:grid-cols-2">
        {workers.map((worker) => (
          <li key={worker.id} className="flex items-center justify-between gap-2 rounded-lg bg-bg-elevated px-3 py-2">
            <span className="min-w-0">
              <span className="block truncate font-mono" title={worker.id}>{worker.id}</span>
              <span className="text-fg-muted">{worker.id !== worker.kind && `${worker.kind} · `}{worker.activeSlots}/{worker.maxSlots} slots used</span>
            </span>
            <span
              title={Date.parse(worker.lastHeartbeatAt) === 0 ? "No heartbeat received" : `Last heartbeat ${worker.lastHeartbeatAt}`}
              className={worker.status === "online" ? "text-ok" : worker.status === "degraded" ? "text-warn" : "text-fg-muted"}
            >
              {worker.status}{worker.heartbeatExpired && " · stale"}
            </span>
          </li>
        ))}
      </ul>
      {!workers.length && <p className="text-fg-muted">No registered workers. Ask an admin to register a worker before sending requests.</p>}
      <div className="space-y-1.5 tabular-nums">
        <p className="flex flex-wrap justify-between gap-1">
          <span>Budget · µUSD</span><span>{remainingMicroUsd.toLocaleString()} of {budgetMicroUsd.toLocaleString()} remaining</span>
        </p>
        <div className="flex h-1.5 overflow-hidden rounded-full bg-border-strong" aria-hidden>
          <div style={{ width: percent(spentMicroUsd) }} className="bg-brand" />
          <div style={{ width: percent(reservedMicroUsd) }} className="bg-warn" />
        </div>
        <p className="text-fg-muted">{spentMicroUsd.toLocaleString()} spent · {reservedMicroUsd.toLocaleString()} reserved</p>
        {simple && <p className="text-fg-muted">Costs are in millionths of a dollar (1,000,000 µUSD = $1).</p>}
      </div>
      {open && <PolicyPreview id={previewId} projectId={projectId} onAccessDenied={onAccessDenied} initialCompare={initialPreview}
        kinds={[...new Set(workers.map((w) => w.kind))]} />}
    </section>
  );
}

export function parseEstimate(value: FormDataEntryValue | null) {
  // Reject fractional or exponent spellings before Number() can round them.
  if (typeof value !== "string" || !/^\d{1,16}$/.test(value)) return null;
  const estimate = Number(value);
  return isMicroUsd(estimate) ? estimate : null;
}

export function previewMessage(result: RoutePreview, dataClass: unknown, privacyTier?: PrivacyTier) {
  if (!isDataClass(dataClass)) throw new Error("Invalid classification.");
  if (result.allowed === true) {
    const { id, locality, kind } = workerRef(result.worker);
    // A response from an older server may have ignored the preview restriction.
    if ((!allowsCloud(dataClass) && locality !== "local") ||
        (privacyTier !== undefined && (privacyTier !== "local" || locality !== "local"))) {
      throw new Error("Invalid route preview.");
    }
    const location = kind === "tailscale-cluster" ? "self-hosted on another machine" : locality;
    return { allowed: true, message: `Allowed · ${location} · ${kind} (${id})` };
  }
  // Never put a server's free-form denial text or error details in UI state.
  switch (result.code) {
    case "LOCAL_COMPUTE_UNAVAILABLE": return { allowed: false, message: "LOCAL_COMPUTE_UNAVAILABLE · No local slot available." };
    case "COMPUTE_UNAVAILABLE":
      if (privacyTier === "tee" || privacyTier === "policy") {
        const missing = privacyTier === "tee" ? "hardware attestation" : "a reviewed zero-retention policy";
        return { allowed: false, message: allowsCloud(dataClass)
          ? `No cloud worker has evidence of ${missing}. Try a self-hosted worker.`
          : "This data must stay on a self-hosted worker." };
      }
      return { allowed: false, message: "COMPUTE_UNAVAILABLE · No compatible slot available." };
    case "BUDGET_EXCEEDED": return { allowed: false, message: "BUDGET_EXCEEDED · Estimate exceeds remaining budget." };
    default: throw new Error("Invalid route preview.");
  }
}

function PolicyPreview({ id, projectId, kinds, initialCompare, onAccessDenied }: PreviewProps & {
  id: string;
  kinds: WorkerKind[];
  initialCompare: boolean;
}) {
  const [result, setResult] = useState<ReturnType<typeof previewMessage> | "loading" | "invalid" | "error" | null>(null);
  const [dataClass, setDataClass] = useState<DataClassification>("restricted-pii");
  const simple = useDensity().mode === "simple";
  const [compare, setCompare] = useState(initialCompare);
  const [plan, setPlan] = useState<AiPlan>(DEFAULT_AI_PLAN);
  const localOnly = !allowsCloud(dataClass);
  const privacyTier = compare ? plan.tier : undefined;
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    if (request.current) return;
    const estimate = parseEstimate(form.get("estimate"));
    if (estimate === null) return setResult("invalid");
    const controller = new AbortController();
    request.current = controller;
    setResult("loading");
    try {
      const response = await apiFetch("/api/compute-router/route-preview", {
        method: "POST", cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId, dataClass, privacyTier, estimatedCostMicroUsd: estimate,
          preferredWorkerKind: form.get("worker") || undefined,
        }),
      });
      setResult(previewMessage(await response.json(), dataClass, privacyTier));
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (reason instanceof ApiError && (reason.status === 401 || reason.status === 403)) onAccessDenied?.();
      setResult("error");
    } finally {
      request.current = null;
    }
  }

  return (
    <form id={id} aria-label="Policy preview" onSubmit={preview} onChange={() => setResult(null)} className="space-y-2 border-t border-border-strong pt-3">
      <p className="text-fg-muted">Check where a request could run without changing live rules, reserving a slot or spending budget.</p>
      <fieldset disabled={result === "loading"} className="min-w-0 space-y-3">
        <div className="grid items-end gap-2 sm:grid-cols-3">
          <label>{simple ? "Type of data" : "Data class"}
            <select name="classification" className={field} value={dataClass} onChange={event => {
              const next = event.target.value;
              if (!isDataClass(next)) return;
              setDataClass(next);
              if (!allowsCloud(next)) setPlan({ ...plan, tier: "local" });
            }}>
              {Object.entries(dataLabels).map(([value, label]) =>
                <option key={value} value={value}>{simple ? label : value}</option>)}
            </select>
          </label>
          <label>Estimate · µUSD
            <input required type="text" inputMode="numeric" name="estimate" defaultValue={0}
              aria-invalid={result === "invalid"} aria-describedby={id + "-result"} className={field} />
          </label>
          <label>Preferred worker
            <select name="worker" className={field}>
              <option value="">Automatic</option>
              {kinds.map((kind) => <option key={kind}>{kind}</option>)}
            </select>
          </label>
        </div>
        <label className="flex items-center gap-2 font-medium">
          <input type="checkbox" checked={compare} onChange={event => setCompare(event.target.checked)} />
          Compare a privacy goal and AI hardware
        </label>
        {compare && (
          <div className="space-y-2 rounded-lg border border-border-strong bg-bg-elevated p-3">
            <p className="text-fg-muted">
              Only the privacy goal filters this preview. Model fit is a guide. Self-hosted workers can include other machines on Tailscale.
            </p>
            {localOnly && <p className="text-ok">Only public and internal data can use cloud workers.</p>}
            <AiPlanner value={plan} localOnly={localOnly} onChange={next => {
              setResult(null);
              setPlan(next);
            }} />
          </div>
        )}
        <button type="submit" className="rounded-lg bg-brand-strong px-3 py-2 font-medium text-white hover:bg-brand-deep disabled:opacity-60">
          {result === "loading" ? "Checking…" : "Preview route"}
        </button>
      </fieldset>
      <p id={id + "-result"} role="status" className="break-words">
        {result === "loading" && "Checking routing policy…"}
        {result === "invalid" && "Enter a whole number from 0 to 9007199254740991 µUSD."}
        {result === "error" && "Could not preview this route. Try again."}
        {result && typeof result === "object" && <span className={result.allowed ? "text-ok" : "text-warn"}>{result.message}</span>}
      </p>
    </form>
  );
}
