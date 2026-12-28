"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import type { AutoDomainStatus } from "@/agent/lib/auto-domains";
import { getAutoDomainStatusAction, repairAutoDomainsAction } from "@/agent/lib/client-actions";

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

/**
 * Shared by Overview and Networking; the repair always requires a click.
 * quiet: only there when there is something to do or to say.
 */
export function AutoDomainNotice({ quiet = false }: { quiet?: boolean }) {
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
        setLoadError("The addresses couldn't be checked. Try again.");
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
        setMessage(`Updated ${addresses(result.updated)}.${result.serverIpUpdated ? " Dokploy knows the new IP address, too." : ""}`);
      } else {
        if ("failedDomainIds" in result) {
          setRetryDomainIds((previous) => [...new Set([...previous, ...result.failedDomainIds])]);
        }
        setError(result.error);
        if ("updated" in result && result.updated > 0) {
          setMessage(`Updated ${addresses(result.updated)} before that. Check again before you try the rest.`);
        }
      }
      await load();
    } catch {
      if (!live.current) return;
      // A lost response can hide a saved host whose routing update failed.
      setRetryDomainIds((previous) => [...new Set([...previous, ...status.domains.map((domain) => domain.domainId)])]);
      setError("The addresses couldn't be updated. Check again before you retry.");
      await load();
    } finally {
      submitting.current = false;
      if (live.current) setPending(false);
    }
  }

  if (quiet && !message && !error && !composeNeedsDeploy.length && !needsUpdate(status, retryDomainIds)) return null;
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

const addresses = (count: number) => `${count} address${count === 1 ? "" : "es"}`;
const needsUpdate = (status: AutoDomainStatus | null, retryDomainIds: string[]) =>
  retryDomainIds.length > 0 || (!!status && (status.staleCount > 0 || status.dokployIpStale));

export function AutoDomainDetails({ status, loading, pending, error, message, composeNeedsDeploy = [], composeLabels = {}, retryDomainIds = [], onUpdate, onRecheck }: DetailsProps) {
  const count = status?.staleCount ?? 0;
  const needsRetry = retryDomainIds.length > 0;
  const stale = needsUpdate(status, retryDomainIds);
  const oldIps = status ? [...new Set(status.domains.map((domain) => domain.oldIp))] : [];
  const busy = loading || pending;

  return (
    <section
      aria-label="Addresses made from this computer's IP address"
      aria-busy={busy}
      className={`space-y-2 rounded-lg border p-3 text-xs ${stale ? "border-[var(--color-warn)]/40 bg-[var(--color-warn-soft)]" : "border-[var(--color-border)] bg-[var(--color-surface)]"}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          {count > 0 ? (
            <p className="break-words font-medium text-[var(--color-warn)]">
              This computer&apos;s IP address changed ({oldIps.join(", ")} → {status?.currentIp}).
            </p>
          ) : (
            <p className="font-medium text-[var(--color-fg-muted)]">Addresses made from this computer&apos;s IP address</p>
          )}
          <p className="break-words text-[var(--color-fg-muted)]">
            IP address now: <span className="font-mono">{status?.currentIp ?? (loading ? "Checking…" : "Unknown")}</span>
          </p>
          {status && (
            <p className="break-words text-[var(--color-fg-muted)]">
              In the addresses of your apps: <span className="font-mono">{status.embeddedIps.join(", ") || "None"}</span>
            </p>
          )}
        </div>
        <button
          type="button"
          aria-label="Check the IP address again"
          disabled={busy}
          onClick={onRecheck}
          className="shrink-0 rounded-md p-1.5 text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)] disabled:opacity-40"
        >
          {busy ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
        </button>
      </div>
      {status && !status.currentIp && (
        <p className="text-[var(--color-fg-subtle)]">That is normal on Windows and Mac. On Linux, type <code>sudo npx switchyard-cli up</code> in a terminal to look for it.</p>
      )}
      {status?.dokployIpStale && (
        <p className="break-words text-[var(--color-fg-muted)]">
          Dokploy {status.dokployIp ? <>still has <span className="font-mono">{status.dokployIp}</span></> : "has none yet"}. After the update, new addresses are right, too.
        </p>
      )}
      {stale && (
        <>
          {count > 0 && (
            <p className="text-[var(--color-fg-muted)]">
              The update puts the new one into these addresses, in all your apps. Nothing else in them changes, and addresses of your own stay as they are.
            </p>
          )}
          {status?.domains.some((domain) => domain.serviceType === "compose") && (
            <p className="text-[var(--color-warn)]">Some of these apps have to be deployed again before their new address opens.</p>
          )}
          {needsRetry && (
            <p className="text-[var(--color-warn)]">Some addresses couldn&apos;t be updated. Try again to finish.</p>
          )}
          <button
            type="button"
            disabled={busy || !status?.currentIp}
            onClick={onUpdate}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--color-brand-strong)] px-3 py-2 text-xs font-semibold text-white hover:bg-[var(--color-brand-deep)] disabled:opacity-40"
          >
            {pending && <Loader2 className="size-3.5 animate-spin" />}
            {pending ? "Updating…" : needsRetry ? "Try the rest again" : count > 0 ? `Update ${addresses(count)}` : "Tell Dokploy the new IP address"}
          </button>
        </>
      )}
      {message && <p role="status" className="text-[var(--color-ok)]">{message}</p>}
      {composeNeedsDeploy.length > 0 && (
        <p role="status" className="break-words text-[var(--color-warn)]">
          Deploy these again, then their new addresses open: {composeNeedsDeploy.map((id) => composeLabels[id] || `App ${id}`).join(", ")}.
        </p>
      )}
      {error && <p role="alert" className="text-[var(--color-danger)]">{error}</p>}
    </section>
  );
}
