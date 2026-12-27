import type { Service } from "../dokploy";
import type { Observation } from "./types";

/** A Docker observation contains no implied evidence from a deploy result. */
export function runtimeObservation(service: Service, ts: number): Observation {
  const { appName, serverId, runtime: snapshot } = service;
  const runtime = serverId === null && typeof appName === "string" && appName.trim() && snapshot &&
    [snapshot.running, snapshot.total].every((n) => Number.isSafeInteger(n) && n >= 0) ? snapshot : undefined;
  const idle = service.status === "idle" && runtime?.health === "not-running" && runtime.desired === undefined;
  return {
    id: service.id,
    ts,
    health: runtime?.desired === 0 ? "scaled" : idle ? "idle" : runtime?.health ?? "unknown",
    running: runtime?.running ?? null,
    total: runtime?.total ?? null,
    cpu: null,
    memory: null,
    errors: null,
    samples: 1,
  };
}
