"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, RefreshCw } from "lucide-react";
import type { AutoDomainStatus } from "@/lib/auto-domains";
import { getAutoDomainStatusAction, repairAutoDomainsAction } from "@/lib/client-actions";

type DetailsProps = {
  status: AutoDomainStatus | null;
  loading: boolean;
  pending: boolean;
  error: string | null;
  message: string | null;
  composeNeedsDeploy?: string[];
  composeLabels?: Record<string, string>;
  retryDomainIds?: string[];
  onUpdate: () => void;
  onRecheck: () => void;
};

/** Shared by Overview and Networking; the repair always requires a click. */
export function AutoDomainNotice() {
  const router = useRouter();
  const [status, setStatus] = useState<AutoDomainStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [composeNeedsDeploy, setComposeNeedsDeploy] = useState<string[]>([]);
  const [retryDomainIds, setRetryDomainIds] = useState<string[]>([]);
  const [composeLabels, setComposeLabels] = useState<Record<string, string>>({});
  const live = useRef(false);
  const latestLoad = useRef<object | null>(null);
  const submitting = useRef(false);

  const load = useCallback(async () => {
    const request = {};
    latestLoad.current = request;
    try {
      const result = await getAutoDomainStatusAction();
      if (!live.current || request !== latestLoad.current) return;
      if (result.ok) {
        setStatus(result.status);
        setLoadError(null);
      } else {
        setLoadError(result.error);
      }
    } catch {
      if (live.current && request === latestLoad.current) {
        setLoadError("Could not check auto URLs. Try again.");
      }
    } finally {
      if (live.current && request === latestLoad.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    live.current = true;
    let active = true;
    void Promise.resolve().then(() => { if (active) return load(); });
    return () => {
      active = false;
      live.current = false;
      latestLoad.current = null;
    };
  }, [load]);

  async function update() {
    if (submitting.current || loading || !status?.currentIp) return;
    submitting.current = true;
    setPending(true);
    setError(null);
    setMessage(null);
    setComposeLabels((previous) => ({
      ...previous,
      ...Object.fromEntries(status.domains
        .filter((domain) => domain.serviceType === "compose" && domain.serviceName)
        .map((domain) => [domain.serviceId, domain.serviceName!])),
    }));
    try {
      const result = await repairAutoDomainsAction(retryDomainIds);
      if (!live.current) return;
      if ("composeNeedsDeploy" in result && result.composeNeedsDeploy.length > 0) {
        setComposeNeedsDeploy((previous) => [...new Set([...previous, ...result.composeNeedsDeploy])]);
      }
      if (result.ok) {
        setRetryDomainIds([]);
        setMessage(`Updated ${result.updated} auto URL${result.updated === 1 ? "" : "s"}.${result.serverIpUpdated ? " Dokploy server IP updated." : ""}`);
      } else {
        if ("failedDomainIds" in result) {
          setRetryDomainIds((previous) => [...new Set([...previous, ...result.failedDomainIds])]);
        }
        setError(result.error);
        if ("updated" in result && result.updated > 0) {
          setMessage(`Updated ${result.updated} auto URL${result.updated === 1 ? "" : "s"} before the error. Recheck the remaining URLs before retrying.`);
        }
      }
      // A partial repair still changes the public URL list and remaining count.
      router.refresh();
      await load();
    } catch {
      if (!live.current) return;
      // A lost response can hide a saved host whose routing update failed.
      setRetryDomainIds((previous) => [...new Set([...previous, ...status.domains.map((domain) => domain.domainId)])]);
      setError("Could not update auto URLs. Recheck before retrying.");
      router.refresh();
      await load();
    } finally {
      submitting.current = false;
      if (live.current) setPending(false);
    }
  }

  return <AutoDomainDetails
    status={status}
    loading={loading}
    pending={pending}
    error={[error, loadError].filter(Boolean).join(" ") || null}
    message={message}
    composeNeedsDeploy={composeNeedsDeploy}
    composeLabels={composeLabels}
    retryDomainIds={retryDomainIds}
    onUpdate={() => { void update(); }}
    onRecheck={() => {
      setLoading(true);
      setError(null);
      setMessage(null);
      void load();
    }}
  />;
}

export function AutoDomainDetails({ status, loading, pending, error, message, composeNeedsDeploy = [], composeLabels = {}, retryDomainIds = [], onUpdate, onRecheck }: DetailsProps) {
  const count = status?.staleCount ?? 0;
  const needsRetry = retryDomainIds.length > 0;
  const stale = count > 0 || !!status?.dokployIpStale || needsRetry;
  const oldIps = status ? [...new Set(status.domains.map((domain) => domain.oldIp))] : [];
  const busy = loading || pending;

  return (
    <section
      aria-label="Server IP and auto URLs"
      aria-busy={busy}
      className={`space-y-2 rounded-lg border p-3 text-xs ${stale ? "border-[var(--color-warn)]/40 bg-[var(--color-warn-soft)]" : "border-[var(--color-border)] bg-[var(--color-surface)]"}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          {count > 0 ? (
            <p className="break-words font-medium text-[var(--color-warn)]">
              Server IP changed ({oldIps.join(", ")} → {status?.currentIp}).
            </p>
          ) : (
            <p className="font-medium text-[var(--color-fg-muted)]">Server IP and auto URLs</p>
          )}
          <p className="break-words text-[var(--color-fg-muted)]">
            Current host IP: <span className="font-mono">{status?.currentIp ?? (loading ? "Checking…" : "Unavailable")}</span>
          </p>
          {status && (
            <p className="break-words text-[var(--color-fg-muted)]">
              IPs in auto URLs: <span className="font-mono">{status.embeddedIps.join(", ") || "None"}</span>
            </p>
          )}
        </div>
        <button
          type="button"
          aria-label="Recheck server IP and auto URLs"
          disabled={busy}
          onClick={onRecheck}
          className="shrink-0 rounded-md p-1.5 text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)] disabled:opacity-40"
        >
          {busy ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
        </button>
      </div>
      {status && !status.currentIp && (
        <p className="text-[var(--color-fg-subtle)]">Run <code>switchyard up</code> on the host to detect its current IP.</p>
      )}
      {status?.dokployIpStale && (
        <p className="break-words text-[var(--color-fg-muted)]">
          Dokploy server IP: <span className="font-mono">{status.dokployIp ?? "Unset"} → {status.currentIp}</span>. This update also fixes future generated URLs.
        </p>
      )}
      {stale && (
        <>
          <p className="text-[var(--color-fg-muted)]">
            Updates auto URLs across your local services. Custom domains and each URL&apos;s HTTPS, port, and path stay unchanged.
          </p>
          {status?.domains.some((domain) => domain.serviceType === "compose") && (
            <p className="text-[var(--color-warn)]">Compose URL changes take effect after redeploying the affected stacks.</p>
          )}
          {needsRetry && (
            <p className="text-[var(--color-warn)]">Some auto URL updates could not be completed. Retry to finish applying them.</p>
          )}
          <button
            type="button"
            disabled={busy || !status?.currentIp}
            onClick={onUpdate}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--color-brand-strong)] px-3 py-2 text-xs font-semibold text-white hover:bg-[var(--color-brand-deep)] disabled:opacity-40"
          >
            {pending && <Loader2 className="size-3.5 animate-spin" />}
            {pending ? "Updating…" : needsRetry ? "Retry updating auto URLs" : count > 0 ? `Update ${count} auto URL${count === 1 ? "" : "s"}` : "Update Dokploy server IP"}
          </button>
        </>
      )}
      {message && <p role="status" className="text-[var(--color-ok)]">{message}</p>}
      {composeNeedsDeploy.length > 0 && (
        <p role="status" className="break-words text-[var(--color-warn)]">
          Redeploy these Compose stacks from Overview to activate their updated URLs: {composeNeedsDeploy.map((id) => composeLabels[id] || `Stack ${id}`).join(", ")}.
        </p>
      )}
      {error && <p role="alert" className="text-[var(--color-danger)]">{error}</p>}
    </section>
  );
}
