/** Times and durations are milliseconds. The browser never needs raw case IDs. */
export interface FlowEvent {
  id: string;
  stage: string;
  at: number;
}

export interface FlowSource {
  name: string;
  kind: "demo" | "csv" | "postgres";
  events: FlowEvent[];
  targetHours: number;
  noun: string; // plural, e.g. "repairs"
}

export interface Mapping {
  id: string;
  stage: string;
  at: string;
}

export interface DatabaseOption {
  id: string;
  name: string;
}

export interface EventTable {
  schema: string;
  table: string;
  columns: string[];
}

export interface Journey {
  id: string;
  events: FlowEvent[];
  duration: number;
  repeated: boolean;
}

export interface Handoff {
  from: string;
  to: string;
}

export interface HandoffStats extends Handoff {
  cases: number;
  count: number;
  median: number;
  total: number;
}

export interface RouteGroup {
  stages: string[];
  journeys: Journey[];
  median: number;
}

export interface FlowStats {
  journeys: Journey[];
  routes: RouteGroup[];
  handoffs: HandoffStats[];
  median: number;
  onTime: number;
  repeated: number;
}

export const MAX_EVENTS = 10000;
export const HOUR = 3_600_000;
