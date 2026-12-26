import "server-only";
import type { LogLine, Sample } from "../docker";
import type { Service } from "../dokploy";
import { parseLogLine } from "../log-explorer";
import type { ReplayIdentity } from "../store";
import { runtimeObservation } from "./runtime";
import type { Observation } from "./types";

/** The collector sees all projects. An ambiguous Docker name cannot identify
 * which of two services produced a sample, even with different database IDs. */
export function recordingTargets(services: readonly Service[]): Map<Service, ReplayIdentity> {
  const names = new Map<string, number>();
  const ids = new Map<string, number>();
  for (const service of services) {
    ids.set(service.id, (ids.get(service.id) ?? 0) + 1);
    if (!service.serverId) names.set(service.appName, (names.get(service.appName) ?? 0) + 1);
  }
  const targets = new Map<Service, ReplayIdentity>();
  for (const service of services) {
    if (service.serverId !== null || names.get(service.appName) !== 1 || ids.get(service.id) !== 1) continue;
    const { id, appName, projectId, environmentId } = service;
    const kind = service.kind === "database" ? service.engine : service.kind;
    if (![id, appName, projectId, environmentId, kind].every((v) => typeof v === "string" && v.trim())) continue;
    targets.set(service, { id, appName, projectId, environmentId, kind });
  }
  return targets;
}

function percentage(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : null;
}

/** CPU, memory and log counts describe the collector's sampled task. The
 * workspace supplies replica health. Never retain the raw task or log data. */
export function captureObservation(
  service: Service,
  ts: number,
  sample: Sample | null,
  tail: readonly LogLine[] | null,
  intervalMs: number,
  previousTs: number,
): Observation {
  // Use Docker timestamps, independent of the log persistence cursor. Reads
  // may finish after the runtime snapshot. Those lines belong to a later tick.
  // A restart must not assign days of historical errors to the first tick.
  const since = Math.max(previousTs, ts - Math.min(intervalMs, 60_000));
  const source = { id: service.id, name: "", appName: "" };
  const eligible = tail?.filter((line) => line.ts > since && line.ts <= ts);
  const errors = eligible?.length
    ? eligible.filter((line) => parseLogLine(line.text, source).level === "error").length
    : null;
  // The collector samples tasks sequentially. Don't attribute a late
  // measurement to an earlier replica snapshot in a large workspace.
  const aligned = sample && Math.abs(sample.ts - ts) <= Math.min(intervalMs, 20_000) ? sample : null;
  return {
    ...runtimeObservation(service, ts),
    cpu: percentage(aligned?.cpu),
    memory: aligned && Number.isFinite(aligned.memLimit) && aligned.memLimit > 0 ? percentage(aligned.memPct) : null,
    errors,
  };
}
