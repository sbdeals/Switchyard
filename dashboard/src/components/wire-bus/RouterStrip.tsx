import { useEffect, useRef, useState, type FormEvent } from "react";
import { Cpu, LockKeyhole, SlidersHorizontal } from "lucide-react";
import { apiFetch } from "@/lib/api-client";
import type { RouterStatus, RoutePreview, WorkerKind } from "@/lib/compute-router/types";

const field = "mt-1 block w-full rounded-lg border border-border-control bg-bg-elevated p-2 text-fg";

export function RouterStrip({ projectId, router }: { projectId: string; router: RouterStatus }) {
  const [open, setOpen] = useState(false);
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
          onClick={() => setOpen(!open)}
          className="inline-flex items-center gap-1.5 rounded-md border border-border-strong px-2.5 py-2 font-medium hover:bg-surface-hover"
        >
          <SlidersHorizontal className="size-3.5" /> Policy preview
        </button>
      </div>
      <p className="flex items-center gap-1.5 text-ok">
        <LockKeyhole className="size-3.5" /> Local only · {policy.localOnly.join(" and ")}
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
      {!workers.length && <p className="text-fg-muted">No registered workers.</p>}
      <div className="space-y-1.5 tabular-nums">
        <p className="flex flex-wrap justify-between gap-1">
          <span>Budget · µUSD</span><span>{remainingMicroUsd.toLocaleString()} of {budgetMicroUsd.toLocaleString()} remaining</span>
        </p>
        <div className="flex h-1.5 overflow-hidden rounded-full bg-border-strong" aria-hidden>
          <div style={{ width: percent(spentMicroUsd) }} className="bg-brand" />
          <div style={{ width: percent(reservedMicroUsd) }} className="bg-warn" />
        </div>
        <p className="text-fg-muted">{spentMicroUsd.toLocaleString()} spent · {reservedMicroUsd.toLocaleString()} reserved</p>
      </div>
      {open && <PolicyPreview projectId={projectId} kinds={[...new Set(workers.map((w) => w.kind))]} />}
    </section>
  );
}

function PolicyPreview({ projectId, kinds }: { projectId: string; kinds: WorkerKind[] }) {
  const [result, setResult] = useState<RoutePreview | "loading" | "error" | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const estimate = Number(form.get("estimate"));
    if (!Number.isSafeInteger(estimate) || estimate < 0 || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setResult("loading");
    try {
      const response = await apiFetch("/api/compute-router/route-preview", {
        method: "POST", cache: "no-store", signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId, dataClass: form.get("classification"), estimatedCostMicroUsd: estimate,
          preferredWorkerKind: form.get("worker") || undefined,
        }),
      });
      setResult(await response.json() as RoutePreview);
    } catch {
      setResult("error");
    } finally {
      request.current = null;
    }
  }

  return (
    <form onSubmit={preview} onChange={() => setResult(null)} className="space-y-2 border-t border-border-strong pt-3">
      <p className="text-fg-muted">Check routing without reserving a slot or spending budget.</p>
      <fieldset disabled={result === "loading"} className="grid grid-cols-2 items-end gap-2 sm:grid-cols-[1fr_1fr_1fr_auto]">
        <label>Data class
          <select name="classification" className={field}>
            {["restricted-pii", "private", "internal", "public"].map((value) => <option key={value}>{value}</option>)}
          </select>
        </label>
        <label>Estimate · µUSD
          <input required type="number" name="estimate" min={0} max={Number.MAX_SAFE_INTEGER} step={1} defaultValue={0} className={field} />
        </label>
        <label>Preferred worker
          <select name="worker" className={field}>
            <option value="">Automatic</option>
            {kinds.map((kind) => <option key={kind}>{kind}</option>)}
          </select>
        </label>
        <button type="submit" className="rounded-lg bg-brand-strong px-3 py-2 font-medium text-white hover:bg-brand-deep disabled:opacity-60">
          {result === "loading" ? "Checking…" : "Preview route"}
        </button>
      </fieldset>
      <p role="status" className="break-words empty:hidden">
        {result === "error" && "Could not preview this route. Try again."}
        {result && typeof result === "object" && (result.allowed
          ? <span className="text-ok">Allowed · {result.worker.locality} · {result.worker.kind} ({result.worker.id})</span>
          : <span className="text-warn">{result.code} · {result.reason}</span>)}
      </p>
    </form>
  );
}
