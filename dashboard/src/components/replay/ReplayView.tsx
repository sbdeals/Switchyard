"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ArrowLeft, History, LoaderCircle, PlayCircle, RefreshCw } from "lucide-react";
import type { ProjectNode, Service } from "@/lib/dokploy";
import type { ServiceReferenceGraph } from "@/lib/service-references";
import { ApiError, apiFetch } from "@/lib/api-client";
import { isSessionExpired, subscribeSessionExpiry } from "@/lib/session-expiry";
import { refreshWorkspace } from "@/lib/workspace-refresh";
import { REPLAY_SERVICE_LIMIT, type Observation, type ReplayHistory, type ReplayRange } from "@/lib/replay/types";
import { deploymentMarks, recordingKey, recordWorkspace, replayGraph, scopedServices } from "@/lib/replay/workspace";
import { exampleReplay } from "@/lib/replay/example";
import { ReplayPlayer, type OpenService } from "./ReplayPlayer";
import { cn } from "@/lib/utils";

type Props = {
  projects: ProjectNode[];
  services: Service[];
  graph: ServiceReferenceGraph;
  onOpen: OpenService;
  accessDenied: boolean;
};

const control = "inline-flex min-h-9 max-w-full items-center justify-center gap-1.5 rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] px-3 py-2 text-xs font-medium hover:bg-[var(--color-surface-hover)]";
const notice = "rounded-xl border border-dashed border-[var(--color-border-strong)] p-8 text-center text-sm text-[var(--color-fg-muted)]";

export default function ReplayView({ projects, services, graph, onOpen, accessDenied }: Props) {
  const [example, setExample] = useState(false);
  const [scope, setScope] = useState("");
  const [range, setRange] = useState<ReplayRange>("1h");
  const expired = useSyncExternalStore(subscribeSessionExpiry, isSessionExpired, () => false);
  const denied = expired || accessDenied;
  const environments = (denied ? [] : projects).flatMap((p) => p.environments.map((e) => ({
    key: JSON.stringify([p.projectId, e.environmentId]), projectId: p.projectId, environmentId: e.environmentId,
    label: `${p.name} / ${e.name}`,
  })));
  const chosen = environments.find((e) => e.key === scope) ??
    environments.find((e) => services.some((s) => s.projectId === e.projectId && s.environmentId === e.environmentId)) ??
    environments[0];
  const scoped = chosen ? scopedServices(services, chosen.projectId, chosen.environmentId) : [];

  return (
    <section aria-label="Incident replay" className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="mr-auto min-w-0">
          <h2 className="flex items-center gap-2 text-lg font-semibold tracking-tight">
            <History className="size-5 text-[var(--color-violet)]" aria-hidden />
            {example ? "Example shop" : "Incident replay"}
          </h2>
          <p className="mt-1 text-xs text-[var(--color-fg-muted)]">
            {example ? "Explore a fictional shop. Replay controls only affect this example."
              : "Rewind a service issue or rehearse an outage without changing anything."}
          </p>
        </div>
        {!example && chosen && (
          <>
            <select aria-label="Replay environment" value={chosen.key} className={cn(control, "sm:max-w-64")}
              onChange={(e) => setScope(e.target.value)}>
              {environments.map((env) => <option key={env.key} value={env.key}>{env.label}</option>)}
            </select>
            <select aria-label="Replay range" value={range} className={control}
              onChange={(e) => setRange(e.target.value as ReplayRange)}>
              <option value="30m">Last 30 minutes</option>
              <option value="1h">Last hour</option>
              <option value="6h">Last 6 hours</option>
            </select>
          </>
        )}
        <button type="button" className={cn(control, "text-[var(--color-violet)]")} onClick={() => setExample(!example)}>
          {example ? <><ArrowLeft aria-hidden className="size-4" />Back to workspace</>
            : <><PlayCircle aria-hidden className="size-4" />Try example</>}
        </button>
      </div>
      {scoped.length > 0 && scoped.length <= REPLAY_SERVICE_LIMIT ? (
        <Recording key={recordingKey(scoped)} services={scoped} graph={graph} range={range} onOpen={onOpen} example={example} />
      ) : example ? <ReplayPlayer input={exampleReplay} /> : denied ? (
        <p className={notice}>Workspace access could not be verified. Refresh or sign in again.</p>
      ) : !scoped.length ? (
        <div className={notice}>
          <h3 className="font-medium text-[var(--color-fg)]">No services to replay here yet</h3>
          <p className="mt-2">Try the example to follow an order from the storefront to a database that stops responding.</p>
        </div>
      ) : (
        <p className={notice}>Choose an environment with up to {REPLAY_SERVICE_LIMIT} services to replay its history.</p>
      )}
    </section>
  );
}

type Scope = Pick<Props, "services" | "graph" | "onOpen"> & { range: ReplayRange };

function Recording({ example, ...scope }: Scope & { example: boolean }) {
  const { services, range } = scope;
  const [revision, setRevision] = useState(0);
  // A denial from the history endpoint can precede the next workspace poll.
  // Drop the tab samples immediately and only resume after a verified retry.
  const [local, setLocal] = useState<Observation[] | null>(() => recordWorkspace([], services));
  const onAccess = useCallback((allowed: boolean) => {
    setLocal((samples) => allowed ? samples ?? [] : null);
  }, []);
  const next = local && recordWorkspace(local, services);
  if (local !== next) setLocal(next);

  // Only the sample data is mounted in the player during the guided tour.
  // Preserve the tab's bounded observations without passing them to the tour.
  if (example) return <ReplayPlayer input={exampleReplay} />;
  return <RecordingWindow key={range + revision} {...scope} local={next ?? []} onAccess={onAccess}
    onUpdate={() => setRevision((n) => n + 1)} />;
}

function RecordingWindow({ services, graph, range, local, onOpen, onUpdate, onAccess }: Scope & {
  local: Observation[];
  onUpdate: () => void;
  onAccess: (allowed: boolean) => void;
}) {
  const { projectId, environmentId } = services[0];
  const query = new URLSearchParams({ projectId, environmentId, range }).toString();
  const [result, setResult] = useState<{ history?: ReplayHistory; error?: string }>();

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      // Keep the playhead's clock still during investigation. Updating takes a
      // fresh full snapshot before reading the next fixed server time window.
      if (!(await refreshWorkspace())) throw new Error("Workspace refresh failed");
      signal.throwIfAborted();
      const response = await apiFetch(`/api/projects/replay?${query}`, { signal, cache: "no-store" });
      const history: ReplayHistory = await response.json();
      if (!signal.aborted) {
        onAccess(true);
        setResult({ history });
      }
    }
    void load().catch((error) => {
      if (signal.aborted) return;
      const denied = error instanceof ApiError && (error.status === 401 || error.status === 403);
      if (denied) onAccess(false);
      setResult({ error: denied ? "Access to this recording could not be verified." :
        "Could not load this recording. Check your connection and try again." });
    });
    return () => controller.abort();
  }, [query, onAccess]);

  const history = result?.history;
  const input = useMemo(() => history && ({
    ...replayGraph(services, graph), until: history.until, range: history.range,
    deploys: deploymentMarks(services),
    observations: [...history.observations, ...local.filter((o) => o.ts <= history.until)],
  }), [services, graph, history, local]);

  if (!result) return <p role="status" className={notice}><LoaderCircle className="mr-2 inline size-4 motion-safe:animate-spin" />Loading recording…</p>;
  const update = <button type="button" className={control} onClick={onUpdate}>
    <RefreshCw aria-hidden className="size-3.5" />{result.error ? "Retry" : "Update recording"}
  </button>;
  if (!history || !input) return <div role="alert" className={notice}>{result.error} {update}</div>;

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--color-fg-muted)]">
        <span>
          {history.store === "off" ? "History storage is off. Replay uses deploys and runtime seen while this view stays open."
            : history.store === "unavailable" ? "History storage is unavailable. Showing deploys and runtime observed in this view."
            : !history.observations.length ? "No stored samples in this window yet. Showing deploys and observations from this view."
            : "Collector history and workspace observations. Update to include newer samples."}
        </span>
        {update}
      </div>
      <ReplayPlayer input={input} onOpen={onOpen} />
    </>
  );
}
