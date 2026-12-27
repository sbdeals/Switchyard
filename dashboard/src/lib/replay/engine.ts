import { resolveRuntimeHealth } from "../service-meta";
import {
  FRAME_COUNT, HEALTH_ORDER, REPLAY_RANGES, type DeployMark, type ImpactPath, type Observation, type ReplayFrame, type ReplayGraph,
  type ReplayHealth, type ReplayInput, type ReplayReading, type Severity,
} from "./types";

export const HEALTH_LABELS: Record<ReplayHealth, string> = {
  running: "Running", degraded: "Degraded", checking: "Checking",
  "not-running": "Not running", scaled: "Scaled to zero", idle: "Idle", unknown: "Unknown",
};

// The legacy "succeeded" mark records a finished deploy, independent of runtime.
export const DEPLOY_LABELS: Record<DeployMark, string> = {
  queued: "queued", started: "started", succeeded: "completed", failed: "failed", cancelled: "cancelled",
};

const healthRank = (health: ReplayHealth) => HEALTH_ORDER.length - HEALTH_ORDER.indexOf(health);
const severityRank: Record<Severity, number> = { danger: 3, warn: 2, ok: 1, unknown: 0 };
export const MEMORY_WATCH = 90;

function severity(reading: ReplayReading): Severity {
  if (reading.health === "not-running" || reading.deploys.some((d) => d.mark === "failed")) return "danger";
  if (reading.health === "degraded" || reading.health === "checking" ||
    (reading.memory ?? 0) >= MEMORY_WATCH || reading.errors) return "warn";
  return reading.health === "running" ? "ok" : "unknown";
}

function peak(a: number | null, b: number | null) {
  return a === null ? b : b === null ? a : Math.max(a, b);
}

/** Fold in dashboard observations using the same ordering as the store.
 * Check historical running labels against the recorded counts too. */
function merge(reading: ReplayReading, observation: Observation) {
  let health = observation.health;
  if (health === "running") {
    const { running, total } = observation;
    health = running === null || total === null ? "unknown" : resolveRuntimeHealth({ health, running, total }) ?? "unknown";
  }
  const difference = healthRank(health) - healthRank(reading.health);
  if (difference > 0 || (difference === 0 && observation.ts >= reading.ts)) {
    reading.ts = observation.ts;
    reading.health = health;
    reading.running = observation.running;
    reading.total = observation.total;
  }
  reading.samples += observation.samples;
  reading.memory = peak(reading.memory, observation.memory);
  reading.cpu = peak(reading.cpu, observation.cpu);
  if (observation.errors !== null) reading.errors = (reading.errors ?? 0) + observation.errors;
}

/** Keep real gaps. The store and this projection both use (start, end]. */
export function replayFrames(input: ReplayInput): ReplayFrame[] {
  const start = input.until - REPLAY_RANGES[input.range];
  const width = REPLAY_RANGES[input.range] / FRAME_COUNT;
  const frames = Array.from({ length: FRAME_COUNT }, (_, index): ReplayFrame => ({
    index, start: start + index * width, end: start + (index + 1) * width, severity: "unknown",
    readings: new Map(input.nodes.map(({ id }) => [id, {
      id, ts: 0, health: "unknown", running: null, total: null, cpu: null, memory: null,
      samples: 0, errors: null, deploys: [], severity: "unknown",
    }])),
  }));
  const at = ({ id, ts }: { id: string; ts: number }) =>
    frames[Math.ceil((ts - start) / width) - 1]?.readings.get(id);
  for (const observation of input.observations) {
    const reading = at(observation);
    if (reading) merge(reading, observation);
  }
  for (const deploy of input.deploys) at(deploy)?.deploys.push(deploy);
  for (const frame of frames) {
    for (const reading of frame.readings.values()) {
      reading.deploys.sort((a, b) => a.ts - b.ts);
      reading.severity = severity(reading);
      if (severityRank[reading.severity] > severityRank[frame.severity]) frame.severity = reading.severity;
    }
  }
  return frames;
}

/** Only actual runtime interruptions can seed a possible dependency impact.
 * A failed build, a planned scale to zero and a gap all mean different things. */
export function interrupted(frame: ReplayFrame): Set<string> {
  return new Set([...frame.readings.values()].filter((r) =>
    r.health === "not-running" || r.health === "degraded").map((r) => r.id));
}

/** Look backwards along consumer → provider edges. Prefer a complete chain of
 * explicit references over even a shorter name-based guess. Each breadth-first
 * walk visits a node once, including in cycles and overlapping scenarios. */
export function traceImpact(graph: ReplayGraph, roots: ReadonlySet<string>, includeHints = true): Map<string, ImpactPath> {
  const consumers = new Map(graph.nodes.map(({ id }) => [id, [] as typeof graph.edges]));
  for (const edge of graph.edges) {
    if (consumers.has(edge.source)) consumers.get(edge.target)?.push(edge);
  }
  const paths = new Map<string, ImpactPath>();
  function walk(hints: boolean) {
    const seen = new Set([...roots].filter((id) => consumers.has(id)));
    const queue = [...seen].map((id) => ({ ids: [id], inferred: false }));
    for (const path of queue) {
      for (const { source, kind } of consumers.get(path.ids[0]) ?? []) {
        if (seen.has(source) || (!hints && kind === "inferred")) continue;
        // A hinted route must follow the same explicit suffix shown by
        // services along the way, even if another hint would be shorter.
        if (paths.has(source) && paths.get(source)?.ids[1] !== path.ids[0]) continue;
        seen.add(source);
        const next = { ids: [source, ...path.ids], inferred: path.inferred || kind === "inferred" };
        queue.push(next);
        if (!paths.has(source)) paths.set(source, next);
      }
    }
  }
  walk(false);
  if (includeHints) walk(true);
  return paths;
}

export function focusService(frame: ReplayFrame): string {
  const readings = [...frame.readings.values()];
  return readings.sort((a, b) => severityRank[b.severity] - severityRank[a.severity] ||
    healthRank(b.health) - healthRank(a.health) || (b.errors ?? 0) - (a.errors ?? 0))[0]?.id ?? "";
}

export interface ReplayEvent {
  index: number;
  id: string;
  ts: number;
  title: string;
  severity: Severity;
}

/** Report changes at the resolution actually observed. Never bridge a gap to
 * infer how long a failure lasted or when the service came back. */
export function replayEvents(frames: ReplayFrame[]): ReplayEvent[] {
  const events: ReplayEvent[] = [];
  for (const { index, readings } of frames) {
    for (const reading of readings.values()) {
      const { id, health, ts, errors, memory } = reading;
      const previous = frames[index - 1]?.readings.get(id);
      for (const deploy of reading.deploys) {
        events.push({ index, id, ts: deploy.ts, title: `Deploy ${DEPLOY_LABELS[deploy.mark]}`,
          severity: deploy.mark === "failed" ? "danger" : "unknown" });
      }
      if (health !== "unknown" && health !== previous?.health &&
        (health !== "running" || (previous && previous.health !== "unknown"))) {
        events.push({ index, id, ts, title: HEALTH_LABELS[health],
          severity: health === "not-running" ? "danger" : health === "running" ? "ok" : health === "scaled" || health === "idle" ? "unknown" : "warn" });
      }
      if (memory !== null && memory >= MEMORY_WATCH && (previous?.memory ?? 0) < MEMORY_WATCH) {
        events.push({ index, id, ts, title: `Memory at ${Math.round(memory)}%`, severity: "warn" });
      }
      if (errors && !previous?.errors) {
        events.push({ index, id, ts, title: `${errors} error ${errors === 1 ? "line" : "lines"}`, severity: "warn" });
      }
    }
  }
  return events.sort((a, b) => b.index - a.index || severityRank[b.severity] - severityRank[a.severity]);
}
