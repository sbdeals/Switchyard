import type { Service } from "../dokploy";
import { resolveRuntimeHealth } from "../service-meta";
import type { Observation } from "./types";

/** A Docker observation contains no implied evidence from a deploy result. */
export function runtimeObservation(service: Service, ts: number): Observation {
  const { appName, serverId, runtime: snapshot } = service;
  const health = serverId === null && typeof appName === "string" && appName.trim() ? resolveRuntimeHealth(snapshot) : undefined;
  const runtime = health ? snapshot : undefined;
  const idle = service.status === "idle" && health === "not-running" && runtime?.desired === undefined;
  return {
    id: service.id,
    ts,
    health: runtime?.desired === 0 && runtime.running === 0 ? "scaled" : idle ? "idle" : health ?? "unknown",
    running: runtime?.running ?? null,
    total: runtime?.total ?? null,
    cpu: null,
    memory: null,
    errors: null,
    samples: 1,
  };
}
