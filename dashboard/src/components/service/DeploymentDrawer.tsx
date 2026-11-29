"use client";

import { useEffect, useId, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { X } from "lucide-react";
import type { AppDeployment, Service } from "@/lib/dokploy";
import { useDialogFocus } from "@/components/use-focus-trap";
import { deploymentForService } from "@/lib/deployment-selection";
import { deploymentBuilder, parseBuildMetadata } from "@/lib/deployment-metadata";
import { formatAbsoluteTime, formatDuration, getDeploymentDuration } from "@/lib/deploy-stats";
import { apiFetch } from "@/lib/api-client";
import { isBuildInProgress, pollBuildLogs } from "@/lib/deployment-build-logs";
import { nextTabIndex } from "@/lib/tab-navigation";
import { DeploymentCommitInfo } from "./DeploymentCommitInfo";
import { DeploymentLogs } from "./DeploymentLogs";
import { DeploymentRuntimeLogs } from "./DeploymentRuntimeLogs";
import { DeploymentNetworkLogs } from "./DeploymentNetworkLogs";

const tabs = ["Details", "Build Logs", "Deploy Logs", "Network (HTTP) Logs"] as const;

export function DeploymentDrawer({ service, deploymentId, onClose, initialTab = 0 }: {
  service: Service;
  deploymentId: string;
  onClose: () => void;
  initialTab?: number;
}) {
  const ref = useDialogFocus<HTMLDivElement>(onClose);
  const id = useId();
  const router = useRouter();
  const [tab, setTab] = useState(initialTab);
  const deployment = deploymentForService([service], service.id, deploymentId);
  const building = isBuildInProgress(deployment?.status);

  useEffect(() => {
    if (!building) return;
    const timer = window.setInterval(() => router.refresh(), 5000);
    return () => window.clearInterval(timer);
  }, [building, router]);

  return (
    <div className="fixed inset-0 z-[60]">
      <div className="absolute inset-0 bg-black/50" onClick={onClose} aria-hidden="true" />
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} className="absolute inset-y-0 right-0 flex w-full max-w-3xl flex-col border-l border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] shadow-2xl">
        <header className="flex items-start justify-between gap-3 border-b border-[var(--color-border)] p-5">
          <div className="min-w-0">
            <p className="text-xs text-[var(--color-fg-muted)]">{service.name} · Deployment</p>
            <h2 id={`${id}-title`} className="mt-1 break-words text-base font-semibold">{deployment?.title ?? "Deployment unavailable"}</h2>
            <p className="mt-1 break-all font-mono text-xs text-[var(--color-fg-subtle)]">{deploymentId}</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close deployment" className="rounded-lg p-2 hover:bg-[var(--color-surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--color-brand)]"><X className="size-5" /></button>
        </header>
        <nav role="tablist" aria-label="Deployment sections" className="flex shrink-0 overflow-x-auto border-b border-[var(--color-border)] px-4" onKeyDown={(event) => {
          const next = nextTabIndex(event.key, tab, tabs.length);
          if (next === null) return;
          event.preventDefault();
          setTab(next);
          document.getElementById(`${id}-tab-${next}`)?.focus();
        }}>
          {tabs.map((label, index) => <button key={label} type="button" role="tab" id={`${id}-tab-${index}`} aria-selected={tab === index} aria-controls={`${id}-panel`} tabIndex={tab === index ? 0 : -1} onClick={() => setTab(index)} className={`shrink-0 border-b-2 px-3 py-3 text-xs font-medium ${tab === index ? "border-[var(--color-brand)] text-[var(--color-fg)]" : "border-transparent text-[var(--color-fg-muted)]"}`}>{label}</button>)}
        </nav>
        <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-tab-${tab}`} tabIndex={0} className="min-h-0 flex-1 overflow-auto p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:p-5">
          {!deployment ? <p role="status">This deployment is no longer available to your account.</p> : <>
            {tab === 0 && <DeploymentDetails service={service} deployment={deployment} />}
            {tab === 1 && <DeploymentLogs service={service} deploymentId={deploymentId} onRuntimeLogs={() => setTab(2)} />}
            {tab === 2 && <DeploymentRuntimeLogs service={service} deploymentId={deploymentId} />}
            {tab === 3 && <DeploymentNetworkLogs service={service} deploymentId={deploymentId} />}
          </>}
        </div>
      </div>
    </div>
  );
}

function DeploymentDetails({ service, deployment }: { service: Service; deployment: AppDeployment }) {
  const [buildLogs, setBuildLogs] = useState("");
  const [logState, setLogState] = useState("Reading build metadata…");
  const [now, setNow] = useState<number | null>(null);
  const building = isBuildInProgress(deployment.status);
  const build = useMemo(() => parseBuildMetadata(buildLogs), [buildLogs]);
  useEffect(() => {
    return pollBuildLogs({
      follow: building,
      read: async (signal) => {
        const params = new URLSearchParams({ serviceId: service.id, deploymentId: deployment.deploymentId });
        const response = await apiFetch(`/api/services/deployment-logs?${params}`, { signal });
        const result = await response.json() as { logs: string; status?: string };
        if (typeof result.logs !== "string") throw new Error("Invalid build logs.");
        return result;
      },
      onLogs: (logs) => {
        setBuildLogs(logs);
        setLogState("Not recorded in available build logs");
        setNow(Date.now());
      },
      onError: () => { setNow(Date.now()); setLogState("Build metadata unavailable; try Build Logs for details."); },
    });
  }, [service.id, deployment.deploymentId, building]);

  const metadata = deployment.metadata;
  const currentBuilder = service.kind === "application" ? deploymentBuilder(service.sourceType === "docker" ? "image" : service.buildType) : null;
  const fields: [string, string | number | null | undefined][] = [
    ["Status", deployment.status],
    ["Author", metadata?.author],
    ["Trigger", metadata?.trigger],
    ["Builder", metadata?.builder ?? build.builder],
    ["Detected runtime / versions", build.runtimes.join(", ") || logState],
    ["Image", metadata?.image],
    ["Region / server", [metadata?.region, metadata?.server].filter(Boolean).join(" / ") || null],
    ["Replicas", metadata?.replicas],
    ["Restart policy", metadata?.restartPolicy],
    ["Created", formatAbsoluteTime(deployment.createdAt)],
    ["Started", formatAbsoluteTime(deployment.startedAt)],
    ["Finished", formatAbsoluteTime(deployment.finishedAt)],
    ["Duration", formatDuration(getDeploymentDuration(deployment, now ?? NaN))],
  ];
  return <div className="space-y-5">
    <DeploymentCommitInfo commit={deployment.commit} />
    {deployment.commit?.sha && <p className="break-all font-mono text-xs">{deployment.commit.sha}</p>}
    <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2">{fields.map(([label, value]) => <div key={label}><dt className="text-xs text-[var(--color-fg-muted)]">{label}</dt><dd className="mt-1 whitespace-pre-wrap break-words text-sm">{value ?? "Not recorded"}</dd></div>)}</dl>
    <section className="space-y-3 rounded-lg border border-[var(--color-border)] p-4">
      <h3 className="text-sm font-semibold">Current service configuration</h3>
      <p className="text-xs text-[var(--color-fg-muted)]">Dokploy may not retain these settings with each deployment. These values describe the service now.</p>
      <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">{([
        ["Builder", currentBuilder], ["Image", service.dockerImage],
        ["Server", service.serverId === null ? "Dokploy local server" : service.serverId],
        ["Replicas", service.replicas],
        ["Restart policy", service.kind === "application" ? service.restartPolicySwarm?.Condition : null],
      ] as const).map(([label, value]) => <div key={label}><dt className="text-xs text-[var(--color-fg-muted)]">{label}</dt><dd className="mt-1 break-all">{value ?? "Not available"}</dd></div>)}</dl>
      <div><h4 className="text-xs text-[var(--color-fg-muted)]">Domains</h4>{service.kind !== "database" && service.domains.length ? <ul className="mt-1 space-y-1 text-sm">{service.domains.map((domain) => <li key={domain.domainId} className="break-all">{domain.https ? "https" : "http"}://{domain.host}{domain.path ?? ""}</li>)}</ul> : <p className="mt-1 text-sm">No domains configured.</p>}</div>
    </section>
  </div>;
}
