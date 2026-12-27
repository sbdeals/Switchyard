import type { ServiceKind } from "../dokploy";
import type { ServiceIconKind } from "../service-icon";

export const REPLAY_RANGES = { "30m": 1_800_000, "1h": 3_600_000, "6h": 21_600_000 } as const;
export type ReplayRange = keyof typeof REPLAY_RANGES;
export const FRAME_COUNT = 60;
export const REPLAY_SERVICE_LIMIT = 64;

/** Worst first, shared by PostgreSQL aggregation and tab-only replay. */
export const HEALTH_ORDER = ["not-running", "degraded", "checking", "scaled", "idle", "running", "unknown"] as const;
export type ReplayHealth = typeof HEALTH_ORDER[number];

/** The worst observed runtime in a time slice, plus independent peaks/counts.
 * Only numeric evidence and closed vocabularies cross the history boundary. */
export interface Observation {
  id: string;
  ts: number;
  health: ReplayHealth;
  running: number | null;
  total: number | null;
  cpu: number | null;
  memory: number | null;
  errors: number | null;
  samples: number;
}

export interface ReplayHistory {
  range: ReplayRange;
  until: number;
  store: "ready" | "off" | "unavailable";
  observations: Observation[];
}

export interface ReplayNode {
  id: string;
  name: string;
  kind: ServiceKind;
  icon: ServiceIconKind;
  routes: number;
  remote: boolean;
  warnings: number;
}

export interface ReplayEdge {
  source: string;
  target: string;
  kind: "reference" | "inferred";
}

export interface ReplayGraph {
  nodes: ReplayNode[];
  edges: ReplayEdge[];
}

export type DeployMark = "queued" | "started" | "succeeded" | "failed" | "cancelled";
export interface ReplayDeploy {
  id: string;
  ts: number;
  mark: DeployMark;
}

export interface ReplayInput extends ReplayGraph {
  range: ReplayRange;
  until: number;
  observations: Observation[];
  deploys: ReplayDeploy[];
}

export type Severity = "danger" | "warn" | "ok" | "unknown";
export interface ReplayReading extends Observation {
  deploys: ReplayDeploy[];
  severity: Severity;
}

export interface ReplayFrame {
  index: number;
  start: number;
  end: number;
  readings: Map<string, ReplayReading>;
  severity: Severity;
}

export interface ImpactPath {
  /** Consumer first, affected dependency last. */
  ids: string[];
  inferred: boolean;
}
