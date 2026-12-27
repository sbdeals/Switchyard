"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Copy, Download, Loader2, Pause, Play, Search } from "lucide-react";
import type { Service } from "@/lib/dokploy";
import { deploymentForService } from "@/lib/deployment-selection";
import { apiFetch } from "@/lib/api-client";
import { filterBuildLogs, isBuildInProgress, pollBuildLogs } from "@/lib/deployment-build-logs";
import { logDownloadFilename } from "@/lib/log-export";
import { AnsiText } from "./AnsiText";

interface DeploymentLogsProps {
  service: Service;
  deploymentId: string;
  onRuntimeLogs?: () => void;
  onLogsLoaded?: (logs: string) => void;
}

const buttonClass = "inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-border)] px-2.5 py-1.5 text-xs text-[var(--color-fg-muted)] hover:text-[var(--color-fg)] disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-[var(--color-brand)]";

/** A new deployment starts with an empty buffer, even before its first read resolves. */
export function DeploymentLogs(props: DeploymentLogsProps) {
  return <DeploymentBuildLogs key={`${props.service.id}:${props.deploymentId}`} {...props} />;
}

function DeploymentBuildLogs({ service, deploymentId, onRuntimeLogs, onLogsLoaded }: DeploymentLogsProps) {
  const [logs, setLogs] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [filter, setFilter] = useState("");
  const [following, setFollowing] = useState(true);
  const [readStatus, setReadStatus] = useState<string | undefined>();
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const onLogsLoadedRef = useRef(onLogsLoaded);
  const deployment = deploymentForService([service], service.id, deploymentId);
  const status = deployment?.status;
  const building = isBuildInProgress(readStatus ?? status);
  const shown = useMemo(() => filterBuildLogs(logs ?? "", filter), [logs, filter]);

  useEffect(() => { onLogsLoadedRef.current = onLogsLoaded; }, [onLogsLoaded]);

  useEffect(() => {
    const params = new URLSearchParams({ serviceId: service.id, deploymentId });
    return pollBuildLogs({
      follow: following && isBuildInProgress(status),
      read: async (signal) => {
        const response = await apiFetch(`/api/services/deployment-logs?${params}`, { signal, cache: "no-store" });
        const result = await response.json() as { logs?: unknown; status?: unknown };
        if (typeof result.logs !== "string") throw new Error("Deployment logs unavailable. Try again.");
        return { logs: result.logs, status: typeof result.status === "string" ? result.status : undefined };
      },
      onLogs: (value, latestStatus) => {
        setLogs(value);
        setReadStatus(latestStatus);
        setError(null);
        onLogsLoadedRef.current?.(value);
      },
      onError: (error) => setError(error instanceof Error ? error.message : "Deployment logs unavailable. Try again."),
    });
  }, [service.id, deploymentId, attempt, following, status]);

  useEffect(() => {
    if (following && stick.current && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [shown, following]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 3000);
    return () => clearTimeout(timer);
  }, [notice]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(shown.text);
      setNotice("Copied visible build logs.");
    } catch {
      setError("Could not copy logs. Check your browser's clipboard permission.");
    }
  }

  function download() {
    const url = URL.createObjectURL(new Blob([shown.text], { type: "text/plain;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = logDownloadFilename(`build-${deploymentId}`, "log");
    document.body.appendChild(link);
    try { link.click(); } finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold">Build logs</h3>
          <p className="mt-1 truncate text-xs text-[var(--color-fg-muted)]">
            {deployment?.title ?? "Deployment"} · {readStatus ?? status ?? "unknown"}
          </p>
          <p className="mt-1 truncate font-mono text-[10px] text-[var(--color-fg-subtle)]">{deploymentId}</p>
        </div>
        {onRuntimeLogs && <button type="button" onClick={onRuntimeLogs} className={buttonClass}>Runtime logs</button>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-40 flex-1">
          <Search aria-hidden="true" className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[var(--color-fg-subtle)]" />
          <input
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Search build logs…"
            aria-label="Search build logs"
            className="w-full rounded-lg border border-[var(--color-border-control)] bg-[var(--color-surface)] py-1.5 pl-8 pr-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-brand)]/50"
          />
        </div>
        <button type="button" onClick={copy} disabled={!shown.text} className={buttonClass}><Copy className="size-3.5" /> Copy visible</button>
        <button type="button" onClick={download} disabled={!shown.text} className={buttonClass}><Download className="size-3.5" /> Download visible</button>
        {building && (
          <button type="button" onClick={() => setFollowing((value) => !value)} aria-pressed={following} className={buttonClass}>
            {following ? <Pause className="size-3.5" /> : <Play className="size-3.5" />} {following ? "Pause follow" : "Follow logs"}
          </button>
        )}
      </div>
      {notice && <p role="status" className="text-xs text-[var(--color-ok)]">{notice}</p>}
      {error && (
        <div role="alert" className="text-sm text-[var(--color-danger)]">
          {error}
          <button type="button" onClick={() => setAttempt((value) => value + 1)} className="ml-2 underline">Retry</button>
        </div>
      )}
      {logs === null ? (
        !error && <p role="status" className="flex items-center gap-2 text-xs text-[var(--color-fg-muted)]"><Loader2 className="size-4 animate-spin" /> Loading deployment logs…</p>
      ) : (
        <div
          ref={scrollRef}
          tabIndex={0}
          role="log"
          aria-label="Deployment build logs"
          aria-live="off"
          onScroll={(event) => {
            const element = event.currentTarget;
            stick.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
          }}
          className="min-h-40 flex-1 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-[var(--color-border)] bg-[var(--color-code-bg)] p-3 font-mono text-[11px] leading-relaxed text-[var(--color-fg-muted)]"
        >
          {!logs ? (building ? "Waiting for this deployment's build output…" : "No build output was recorded for this deployment, or its log has expired.")
            : !shown.text ? "No build logs match your search." : <AnsiText value={shown} />}
        </div>
      )}
      <p className="text-[10px] text-[var(--color-fg-subtle)]">
        {building && following ? "Following this build. " : ""}Last 10,000 lines, up to 2 million characters. Copy and download include the filtered, redacted text.
      </p>
    </div>
  );
}
