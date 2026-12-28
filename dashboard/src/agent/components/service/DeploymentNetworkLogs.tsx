"use client";

import { useEffect, useMemo, useState } from "react";
import { Loader2, RefreshCw, Search } from "lucide-react";
import type { Service } from "@/agent/lib/dokploy";
import { apiFetch } from "@/agent/lib/api-client";
import { filterAccessLogs, type AccessLogStatusClass, type DeploymentNetworkLogResult } from "@/agent/lib/access-logs";

export function NetworkLogSetup() {
  return (
    <details className="rounded-lg border border-[var(--color-border)] p-3 text-xs text-[var(--color-fg-muted)]">
      <summary className="cursor-pointer font-medium text-[var(--color-fg)]">Connect HTTP logs (host operator setup)</summary>
      <ol className="mt-3 list-decimal space-y-2 pl-5">
        <li>Run <code>switchyard up --http-logs</code> on the Dokploy host to configure JSON access logging, bounded retention and the dashboard mount. Use <code>switchyard status</code> to check HTTP logs; <code>switchyard up --no-http-logs</code> opts out.</li>
        <li>For manual setup, configure <code>accessLog</code> in <code>/etc/dokploy/traefik/traefik.yml</code> to write JSON to <code>/etc/dokploy/traefik/dynamic/switchyard-access/access.log</code>, with bounded rotation.</li>
        <li>Mount only the dedicated <code>/etc/dokploy/traefik/dynamic/switchyard-access</code> directory into the dashboard at <code>/var/log/switchyard-traefik-access</code> read-only, set <code>SWITCHYARD_NETWORK_LOGS=1</code> and <code>SWITCHYARD_NETWORK_LOGS_PATH=/var/log/switchyard-traefik-access/access.log</code>, then restart the dashboard. Keep the parent directory containing certificate keys out of this mount.</li>
        <li>Send a request to the service and refresh this tab. Existing legacy log mounts remain supported; the dedicated default may not appear in Dokploy’s Requests page.</li>
      </ol>
      <p className="mt-3">Enabling host logging records requests on disk and consumes storage. Opening this tab or expanding these instructions does not change host configuration.</p>
    </details>
  );
}

export function DeploymentNetworkLogs(props: { service: Service; deploymentId: string }) {
  // Drop the old service's data and filters synchronously when selection changes.
  return <NetworkLogs key={`${props.service.id}:${props.deploymentId}`} {...props} />;
}

function NetworkLogs({ service, deploymentId }: { service: Service; deploymentId: string }) {
  const [result, setResult] = useState<DeploymentNetworkLogResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<AccessLogStatusClass>("all");
  const [follow, setFollow] = useState(true);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      try {
        const params = new URLSearchParams({ serviceId: service.id, deploymentId });
        const response = await apiFetch(`/api/agent/services/deployment-network-logs?${params}`, { signal: controller.signal, cache: "no-store" });
        const data = await response.json() as DeploymentNetworkLogResult;
        if (controller.signal.aborted) return;
        setResult(data);
        setError(null);
        if (follow && data.state === "ready" && data.live) timer = setTimeout(read, 5_000);
      } catch (failure) {
        if (controller.signal.aborted) return;
        setError(failure instanceof Error ? failure.message : "HTTP request logs unavailable. Try again.");
        if (follow) timer = setTimeout(read, 5_000);
      }
    }
    void read();
    return () => { controller.abort(); if (timer) clearTimeout(timer); };
  }, [service.id, deploymentId, follow, attempt]);

  const entries = useMemo(() => filterAccessLogs(result?.entries ?? [], search, status), [result, search, status]);
  const buttonClass = "rounded-lg border border-[var(--color-border)] px-2.5 py-1.5 text-xs hover:bg-[var(--color-surface-hover)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand)] disabled:cursor-not-allowed disabled:opacity-50";
  const canFollow = result?.state === "ready" && result.live;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <p className="text-xs text-[var(--color-fg-muted)]">Service HTTP requests during this deployment’s time window. Traefik cannot identify the deployed image; requests during a failed build may reach the previous deployment.</p>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex min-w-40 flex-1 items-center gap-2 rounded-lg border border-[var(--color-border)] px-2 py-1.5 focus-within:ring-2 focus-within:ring-[var(--color-brand)]/50">
          <Search className="size-3.5 text-[var(--color-fg-subtle)]" aria-hidden="true" />
          <input aria-label="Search HTTP request logs" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search method, path or status" className="min-w-0 flex-1 bg-transparent text-xs outline-none" />
        </label>
        <select aria-label="HTTP status class" value={status} onChange={(event) => setStatus(event.target.value as AccessLogStatusClass)} className={buttonClass}>
          <option value="all">All statuses</option>
          {["1xx", "2xx", "3xx", "4xx", "5xx"].map((value) => <option key={value} value={value}>{value}</option>)}
        </select>
        <button type="button" aria-pressed={Boolean(canFollow && follow)} disabled={!canFollow} onClick={() => setFollow((value) => !value)} className={buttonClass}>{canFollow && follow ? "Pause follow" : "Follow logs"}</button>
        <button type="button" aria-label="Refresh HTTP request logs" onClick={() => setAttempt((value) => value + 1)} className={buttonClass}><RefreshCw className="size-3.5" aria-hidden="true" /></button>
      </div>
      {error ? (
        <p role="alert" className="text-xs text-[var(--color-danger)]">{error} <button type="button" onClick={() => setAttempt((value) => value + 1)} className="underline">Try again</button></p>
      ) : result === null ? (
        <p role="status" className="flex items-center gap-2 text-xs text-[var(--color-fg-muted)]"><Loader2 className="size-4 animate-spin" aria-hidden="true" /> Loading HTTP request logs…</p>
      ) : result.state !== "ready" ? (
        <>
          <p role="status" className="text-sm text-[var(--color-fg-muted)]">{result.message}</p>
          {(result.state === "disabled" || result.state === "unavailable") && <NetworkLogSetup />}
        </>
      ) : (
        <>
          <p className="text-[10px] text-[var(--color-fg-subtle)]">
            {result.since && <>From {new Date(result.since).toLocaleString()}</>}{result.until && <> to {new Date(result.until).toLocaleString()}</>}
            {result.live && follow ? " · Updates every 5 seconds" : " · Follow paused or deployment window ended"}
          </p>
          <div tabIndex={0} role="region" aria-label="HTTP request logs" className="min-h-0 flex-1 overflow-auto rounded-lg border border-[var(--color-border)]">
            <table className="w-full text-left font-mono text-[11px]">
              <caption className="sr-only">HTTP requests for the selected deployment window</caption>
              <thead className="sticky top-0 bg-[var(--color-surface)] text-[var(--color-fg-muted)]"><tr>
                {["Time", "Method", "Path", "Status", "Duration", "Client (masked)"].map((heading) => <th key={heading} scope="col" className="whitespace-nowrap px-3 py-2 font-medium">{heading}</th>)}
              </tr></thead>
              <tbody>{entries.map((entry, index) => <tr key={`${entry.time}:${index}`} className="border-t border-[var(--color-border)]">
                <td className="whitespace-nowrap px-3 py-2"><time dateTime={entry.time} title={entry.time}>{new Date(entry.time).toLocaleTimeString()}</time></td>
                <td className="px-3 py-2">{entry.method}</td>
                <td className="max-w-96 break-all px-3 py-2">{entry.path}</td>
                <td className={`px-3 py-2 ${entry.status >= 500 ? "text-[var(--color-danger)]" : entry.status >= 400 ? "text-[var(--color-warn)]" : ""}`}>{entry.status}</td>
                <td className="whitespace-nowrap px-3 py-2">{entry.durationMs === null ? "—" : `${entry.durationMs.toFixed(1)} ms`}</td>
                <td className="whitespace-nowrap px-3 py-2">{entry.client ?? "—"}</td>
              </tr>)}</tbody>
            </table>
            {!entries.length && <p role="status" className="p-4 text-xs text-[var(--color-fg-muted)]">{result.entries.length ? "No requests match these filters." : "No retained HTTP requests match this service and deployment window. Send a request to its domain, or check JSON access logging and retention in Dokploy."}</p>}
          </div>
          <p className="text-[10px] text-[var(--color-fg-subtle)]">{entries.length} of {result.entries.length} retained requests · Up to 500 matches from the latest 2 MiB / 10,000 lines. Query strings and headers are omitted.{result.truncated ? " Older requests were omitted by the read limit." : ""}</p>
        </>
      )}
    </div>
  );
}
