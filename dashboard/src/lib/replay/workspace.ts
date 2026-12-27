import type { Service } from "../dokploy";
import { resolveServiceIcon } from "../service-icon";
import type { ServiceReferenceGraph } from "../service-references";
import { runtimeObservation } from "./runtime";
import { REPLAY_RANGES, type DeployMark, type Observation, type ReplayDeploy, type ReplayGraph } from "./types";

/** Never retain a whole workspace object, free-form warning or env key in the
 * recording. Wiring represents the present configuration throughout playback. */
export function replayGraph(services: Service[], graph: ServiceReferenceGraph): ReplayGraph {
  const ids = new Set(services.map((s) => s.id));
  return {
    nodes: services.map((s) => ({
      id: s.id, name: s.name, kind: s.kind, icon: resolveServiceIcon(s),
      routes: s.kind === "database" ? 0 : s.domains.filter((d) => d.host?.trim()).length,
      remote: !!s.serverId, warnings: Object.hasOwn(graph.warnings, s.id) ? graph.warnings[s.id].length : 0,
    })),
    edges: graph.edges.filter((e) => ids.has(e.source) && ids.has(e.target) && e.source !== e.target)
      .map(({ source, target, kind }) => ({ source, target, kind })),
  };
}

export function deploymentMarks(services: Service[]): ReplayDeploy[] {
  const result: ReplayDeploy[] = [];
  for (const { id, deployments } of services) {
    for (const deployment of deployments ?? []) {
      const push = (ts: number, mark: DeployMark) => {
        if (Number.isFinite(ts)) result.push({ id, ts, mark });
      };
      const created = Date.parse(deployment.createdAt);
      const start = Date.parse(deployment.startedAt ?? "");
      const finish = Date.parse(deployment.finishedAt ?? "");
      push(created, "queued");
      if (!Number.isFinite(created) || start >= created) push(start, "started");
      if (finish < start || finish < created) continue;
      switch (deployment.status) {
        case "done": push(finish, "succeeded"); break;
        case "error": push(finish, "failed"); break;
        case "cancelled":
        case "canceled": push(finish, "cancelled"); break;
      }
    }
  }
  return result;
}

/** The server only updates runtimeObservedAt for services it observed.
 * Optimistic actions and services omitted from partial polls don't add rows. */
export function recordWorkspace(previous: Observation[], services: Service[]): Observation[] {
  const latest = new Map<string, number>();
  for (const { id, ts } of previous) latest.set(id, Math.max(latest.get(id) ?? 0, ts));
  const added: Observation[] = [];
  for (const service of services) {
    const ts = service.runtimeObservedAt;
    if (!ts || !Number.isSafeInteger(ts) || ts <= (latest.get(service.id) ?? 0) || !service.runtime || service.serverId !== null) continue;
    added.push(runtimeObservation(service, ts));
  }
  if (!added.length) return previous;
  const cutoff = Math.max(...added.map((o) => o.ts)) - REPLAY_RANGES["6h"];
  // About six hours of full workspace polls at the largest supported scope.
  return [...previous.filter((o) => o.ts > cutoff), ...added].slice(-70_000);
}

export function scopedServices(services: Service[], projectId: string, environmentId: string): Service[] {
  return services.filter((s) => s.projectId === projectId && s.environmentId === environmentId);
}

/** A transfer, replacement, or loss of access remounts the recording, clearing
 * its tab-only samples and aborting any requests still targeting the old set. */
export function recordingKey(services: Service[]): string {
  return JSON.stringify(services.map((s) => JSON.stringify([
    s.projectId, s.environmentId, s.kind === "database" ? s.engine : s.kind,
    s.id, s.appName, s.serverId === null, s.serverId, s.createdAt,
  ])).sort());
}
