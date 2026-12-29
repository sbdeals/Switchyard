"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Copy, Loader2, Pause, Play, Search } from "lucide-react";
import type { Service } from "@/agent/lib/dokploy";
import { apiFetch } from "@/agent/lib/api-client";
import { parseAnsi } from "@/agent/lib/ansi";
import { copyVisibleLogs } from "@/agent/lib/log-export-client";
import { DEPLOYMENT_RUNTIME_LINE_LIMIT, type DeploymentRuntimeResult, type RuntimeSeverity } from "@/agent/lib/deployment-runtime-logs";
import { AnsiText } from "./AnsiText";
import { Btn } from "./primitives";

export function DeploymentRuntimeLogs({ service, deploymentId }: { service: Service; deploymentId: string }) {
  // A key also protects consumers that switch selections without remounting the
  // surrounding drawer: old logs and in-flight reads never cross deployments.
  return <RuntimeLogView key={`${service.id}:${deploymentId}`} service={service} deploymentId={deploymentId} />;
}

function RuntimeLogView({ service, deploymentId }: { service: Service; deploymentId: string }) {
  const [result, setResult] = useState<DeploymentRuntimeResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [severity, setSeverity] = useState<"all" | RuntimeSeverity>("all");
  const [follow, setFollow] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const params = new URLSearchParams({ serviceId: service.id, deploymentId });
    async function refresh() {
      try {
        const response = await apiFetch(`/api/agent/services/deployment-runtime-logs?${params}`, { signal: controller.signal, cache: "no-store" });
        const data = await response.json() as DeploymentRuntimeResult;
        if (controller.signal.aborted) return;
        setResult({ ...data, lines: data.lines.slice(-DEPLOYMENT_RUNTIME_LINE_LIMIT) });
        setError(null);
        if (follow && data.live) timer = setTimeout(refresh, 3000);
      } catch (error) {
        if (controller.signal.aborted) return;
        setError(error instanceof Error ? error.message : "Deployment runtime logs unavailable.");
        if (follow) timer = setTimeout(refresh, 3000);
      }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [service.id, deploymentId, follow, attempt]);

  const shown = useMemo(() => {
    const query = filter.toLowerCase();
    return (result?.lines ?? []).map((line) => ({ ...line, parsed: parseAnsi(line.text) }))
      .filter((line) => (severity === "all" || line.severity === severity) &&
        (!query || line.parsed.text.toLowerCase().includes(query)));
  }, [result, filter, severity]);

  useEffect(() => {
    if (follow && stick.current && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [result, follow]);

  async function copy() {
    try {
      await copyVisibleLogs(shown.map((line) => ({ ts: line.ts, text: line.parsed.text })));
      setNotice(`Copied ${shown.length} visible log lines.`);
    } catch {
      setNotice("Could not copy logs. Check your browser's clipboard permission.");
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-40 flex-1">
          <Search aria-hidden="true" className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[var(--color-fg-subtle)]" />
          <input
            aria-label="Search deployment runtime logs"
            placeholder="Search deploy logs…"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            className="w-full rounded-lg border border-[var(--color-border-control)] bg-[var(--color-surface)] py-1.5 pl-8 pr-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-brand)]/50"
          />
        </div>
        <select
          aria-label="Runtime log severity"
          value={severity}
          onChange={(event) => setSeverity(event.target.value as typeof severity)}
          className="rounded-lg border border-[var(--color-border-control)] bg-[var(--color-surface)] px-2 py-1.5 text-xs focus-visible:ring-2 focus-visible:ring-[var(--color-brand)]/50"
        >
          <option value="all">All severities</option>
          <option value="error">Error</option>
          <option value="warn">Warning</option>
          <option value="info">Info</option>
          <option value="debug">Debug</option>
        </select>
        <Btn onClick={() => setFollow((value) => !value)} disabled={result?.live === false}>
          {follow ? <Pause aria-hidden="true" className="size-3.5" /> : <Play aria-hidden="true" className="size-3.5" />}
          {follow ? "Pause follow" : "Follow logs"}
        </Btn>
        <Btn onClick={copy} disabled={shown.length === 0}><Copy aria-hidden="true" className="size-3.5" /> Copy visible</Btn>
      </div>
      <p className="text-xs text-[var(--color-fg-subtle)]">
        Containers created during this deployment · latest {DEPLOYMENT_RUNTIME_LINE_LIMIT.toLocaleString()} retained lines.
        {result?.until ? " Ends at the deployment's finish or the next successful deployment." : ""}
      </p>
      <div role="status" className="text-xs text-[var(--color-fg-muted)]">
        {error ? follow ? "Disconnected · tries again every 3 seconds" : "Disconnected" : !result ? "Connecting…" : result.live ? follow ? "Live · refreshes every 3 seconds" : "Follow paused" : "Historical snapshot"}
        {result?.truncated ? " · Older or very long lines are left out." : ""}
      </div>
      {notice && <p role="status" className="text-xs text-[var(--color-fg-muted)]">{notice}</p>}
      {error && (
        <p role="alert" className="text-xs text-[var(--color-danger)]">
          {error} <button type="button" onClick={() => setAttempt((value) => value + 1)} className="rounded underline focus-visible:ring-2 focus-visible:ring-[var(--color-brand)]">Try again</button>
        </p>
      )}
      <div
        ref={scrollRef}
        role="log"
        aria-label="Deployment runtime logs"
        aria-live="off"
        tabIndex={0}
        onScroll={(event) => {
          const element = event.currentTarget;
          stick.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
        }}
        className="min-h-48 flex-1 overflow-auto rounded-lg border border-[var(--color-border)] bg-[var(--color-code-bg)] p-3 font-mono text-[11px] leading-relaxed focus-visible:ring-2 focus-visible:ring-[var(--color-brand)]/50"
      >
        {!result && !error ? (
          <p className="flex items-center gap-2 text-[var(--color-fg-subtle)]"><Loader2 aria-hidden="true" className="size-4 animate-spin" /> Loading deploy logs…</p>
        ) : result?.message && result.lines.length === 0 ? (
          <p className="text-[var(--color-fg-subtle)]">{result.message}</p>
        ) : shown.length === 0 ? (
          <p className="text-[var(--color-fg-subtle)]">No runtime logs match the current filters.</p>
        ) : shown.map((line, index) => (
          <div key={`${line.ts}:${index}`} className="flex gap-3 whitespace-pre-wrap break-all">
            <time dateTime={new Date(line.ts).toISOString()} className="shrink-0 select-none text-[var(--color-fg-subtle)]">{new Date(line.ts).toLocaleTimeString()}</time>
            <span className="min-w-0 text-[var(--color-fg-muted)]"><AnsiText value={line.parsed} /></span>
          </div>
        ))}
      </div>
    </div>
  );
}
