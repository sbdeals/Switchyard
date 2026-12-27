"use client";

import { useEffect, useId, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { motion } from "framer-motion";
import { TabIndicator } from "./TabIndicator";
import { X } from "lucide-react";
import type { AppDeployment, Service } from "@/lib/dokploy";
import { useDialogFocus } from "@/components/use-focus-trap";
import { deploymentForService } from "@/lib/deployment-selection";
import { deploymentBuilder, deploymentImage, deploymentTrigger, parseBuildMetadata, type BuildMetadata } from "@/lib/deployment-metadata";
import { formatLocalDeploymentTime, formatDuration, getDeploymentDuration } from "@/lib/deploy-stats";
import { currentRuntimeLabel, deploymentStatusLabel } from "@/lib/deployment-display";
import type { CurrentSwarmConfiguration } from "@/lib/deployment-runtime-config";
import { apiFetch } from "@/lib/api-client";
import { isBuildInProgress, pollBuildLogs } from "@/lib/deployment-build-logs";
import { nextTabIndex } from "@/lib/tab-navigation";
import { DeploymentCommitInfo } from "./DeploymentCommitInfo";
import { DeploymentLogs } from "./DeploymentLogs";
import { DeploymentRuntimeLogs } from "./DeploymentRuntimeLogs";
import { DeploymentNetworkLogs } from "./DeploymentNetworkLogs";

const tabs = ["Details", "Build Logs", "Deploy Logs", "Network (HTTP) Logs"] as const;
const subscribeToHydration = () => () => {};
const hydrated = () => true;
const serverHydrated = () => false;

export function DeploymentDrawer({ service, deploymentId, onClose, initialTab = 0 }: {
  service: Service;
  deploymentId: string;
  onClose: () => void;
  initialTab?: number;
}) {
  const ref = useDialogFocus<HTMLDivElement>(onClose);
  const id = useId();
  const [tab, setTab] = useState(initialTab);
  const deployment = deploymentForService([service], service.id, deploymentId);

  return (
    <div className="fixed inset-0 z-[60]">
      <div className="sy-overlay absolute inset-0 bg-black/50" onClick={onClose} aria-hidden="true" />
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} className="sy-panel absolute inset-y-0 right-0 flex w-full max-w-3xl flex-col border-l border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] shadow-2xl">
        <header className="flex items-start justify-between gap-3 border-b border-[var(--color-border)] p-5">
          <div className="min-w-0">
            <p className="text-xs text-[var(--color-fg-muted)]">{service.name} · Deployment</p>
            <h2 id={`${id}-title`} className="mt-1 break-words text-base font-semibold">{deployment?.title ?? "Deployment unavailable"}</h2>
            <p className="mt-1 break-all font-mono text-xs text-[var(--color-fg-subtle)]">{deploymentId}</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close deployment" className="rounded-lg p-2 hover:bg-[var(--color-surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--color-brand)]"><X className="size-5" /></button>
        </header>
        <motion.nav layoutScroll role="tablist" aria-label="Deployment sections" className="flex shrink-0 overflow-x-auto border-b border-[var(--color-border)] px-4" onKeyDown={(event) => {
          const next = nextTabIndex(event.key, tab, tabs.length);
          if (next === null) return;
          event.preventDefault();
          setTab(next);
          document.getElementById(`${id}-tab-${next}`)?.focus();
        }}>
          {tabs.map((label, index) => (
            <button key={label} type="button" role="tab" id={`${id}-tab-${index}`}
              aria-selected={tab === index} aria-controls={`${id}-panel`} tabIndex={tab === index ? 0 : -1}
              onClick={() => setTab(index)}
              className="relative shrink-0 px-3 py-3 text-xs font-medium text-fg-muted transition-colors hover:text-fg focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand aria-selected:text-fg">
              {label}
              {tab === index && <TabIndicator group={id} />}
            </button>
          ))}
        </motion.nav>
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
  const [logState, setLogState] = useState<string | null>("Reading build metadata…");
  const [currentSwarm, setCurrentSwarm] = useState<CurrentSwarmConfiguration | null>(null);
  const [now, setNow] = useState<number | null>(null);
  const isHydrated = useSyncExternalStore(subscribeToHydration, hydrated, serverHydrated);
  const building = isBuildInProgress(deployment.status);
  const build = useMemo(() => parseBuildMetadata(buildLogs), [buildLogs]);
  useEffect(() => {
    const tick = window.setTimeout(() => setNow(Date.now()), 0);
    const timer = building ? window.setInterval(() => setNow(Date.now()), 1000) : undefined;
    return () => { window.clearTimeout(tick); window.clearInterval(timer); };
  }, [building]);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ serviceId: service.id, deploymentId: deployment.deploymentId });
    void apiFetch(`/api/services/deployment-runtime-config?${params}`, { signal: controller.signal, cache: "no-store" })
      .then((response) => response.json())
      .then((result: { configuration: CurrentSwarmConfiguration | null }) => {
        if (!controller.signal.aborted) setCurrentSwarm(result.configuration);
      })
      .catch(() => { if (!controller.signal.aborted) setCurrentSwarm(null); });
    return () => controller.abort();
  }, [service.id, deployment.deploymentId, building]);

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
        setLogState(null);
      },
      onError: () => setLogState("Build metadata unavailable; try Build Logs for details."),
    });
  }, [service.id, deployment.deploymentId, building]);

  return <DeploymentDetailsContent service={service} deployment={deployment} build={build} currentSwarm={currentSwarm} now={now} isHydrated={isHydrated} logState={logState} />;
}

export function DeploymentDetailsContent({ service, deployment, build, currentSwarm, now, isHydrated, logState }: {
  service: Service;
  deployment: AppDeployment;
  build: BuildMetadata;
  currentSwarm: CurrentSwarmConfiguration | null;
  now: number | null;
  isHydrated: boolean;
  logState: string | null;
}) {
  const metadata = deployment.metadata;
  const currentBuilder = service.kind === "application" ? deploymentBuilder(service.sourceType === "docker" ? "image" : service.buildType) : null;
  const duration = getDeploymentDuration(deployment, now ?? NaN);
  const localTime = (value: string | null | undefined) => value && Number.isFinite(Date.parse(value))
    ? <time dateTime={value}>{isHydrated ? formatLocalDeploymentTime(value) : "…"}</time> : null;
  const fields: [string, ReactNode][] = [
    ["Deployment job", deploymentStatusLabel(deployment.status)],
    ["Runtime now", currentRuntimeLabel(service.runtime)],
    ["Author", metadata?.author],
    ["Trigger", deploymentTrigger(deployment)],
    ["Builder", metadata?.builder ?? build.builder],
    ["Detected runtime / versions", build.runtimes.join(", ")],
    ["Image", metadata?.image],
    ["Region / server", [metadata?.region, metadata?.server].filter(Boolean).join(" / ") || null],
    ["Replicas", metadata?.replicas],
    ["Restart policy", metadata?.restartPolicy],
    ["Created", localTime(deployment.createdAt)],
    ["Started", localTime(deployment.startedAt)],
    ["Finished", localTime(deployment.finishedAt)],
    ["Duration", duration === null ? null : formatDuration(duration)],
  ];
  return <div className="space-y-5">
    <DeploymentCommitInfo commit={deployment.commit} />
    {deployment.commit?.sha && <p className="break-all font-mono text-xs">{deployment.commit.sha}</p>}
    <DetailFields fields={fields} />
    {logState && <p role="status" className="text-xs text-[var(--color-fg-muted)]">{logState}</p>}
    <section className="space-y-3 rounded-lg border border-[var(--color-border)] p-4">
      <h3 className="text-sm font-semibold">Current service configuration</h3>
      <p className="text-xs text-[var(--color-fg-muted)]">Dokploy may not retain these settings with each deployment. These values describe the service now.</p>
      <DetailFields fields={[
        ["Builder", currentBuilder], [service.kind === "application" && service.sourceType === "docker" ? "Image" : "Image (inferred)", deploymentImage(service)],
        ["Server", service.serverId === null ? "Dokploy local server" : service.serverId],
        ["Replicas", currentSwarm ? currentSwarm.replicas : service.replicas],
        ["Restart policy", currentSwarm ? currentSwarm.restartPolicy : (service.kind === "application" ? service.restartPolicySwarm?.Condition : null)],
      ]} />
      {currentSwarm && <p className="text-xs text-[var(--color-fg-muted)]">Replicas and restart policy are read from the current Docker Swarm service.</p>}
      <div><h4 className="text-xs text-[var(--color-fg-muted)]">Domains</h4>{service.kind !== "database" && service.domains.length ? <ul className="mt-1 space-y-1 text-sm">{service.domains.map((domain) => <li key={domain.domainId} className="break-all">{domain.https ? "https" : "http"}://{domain.host}{domain.path ?? ""}</li>)}</ul> : <p className="mt-1 text-sm">No domains configured.</p>}</div>
    </section>
  </div>;
}

function DetailFields({ fields }: { fields: [string, ReactNode][] }) {
  return <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2">{fields
    .filter(([, value]) => value !== null && value !== undefined && value !== "")
    .map(([label, value]) => <div key={label}><dt className="text-xs text-[var(--color-fg-muted)]">{label}</dt><dd className="mt-1 whitespace-pre-wrap break-words text-sm">{value}</dd></div>)}</dl>;
}
