// The only data sent to the browser. Raw service details and log lines stay on the server.
export type Health = "green" | "amber" | "red";

export interface Budgets {
  /** Minimum percentage of successful checks. */
  uptimePct: number;
  /** Maximum observed 95th percentile response time, in milliseconds. */
  latencyMs: number;
  /** Maximum percentage of requests that failed on the server. */
  errorPct: number;
}

export const DEFAULT_BUDGETS: Budgets = { uptimePct: 99.9, latencyMs: 1000, errorPct: 1 };

export type Playbook = "restart" | "flush-cache" | "rollback" | "memory";

export interface PlaybookOption {
  id: Playbook;
  label: string;
  description: string;
}

export interface HealthCard {
  serviceId: string;
  name: string;
  health: Health;
  status: string;
  cause: string;
  nextStep: string;
  /** A missing measurement is unknown, never a successful check. */
  uptimePct: number | null;
  latencyMs: number | null;
  errorPct: number | null;
  memoryPct: number | null;
  cpuPct: number | null;
  checks: number;
  requests: number;
  playbooks: PlaybookOption[];
}

export interface SlaAlert {
  id: string;
  serviceId: string;
  name: string;
  metric: keyof Budgets;
  message: string;
  acknowledged: boolean;
}

export interface DailyDigest {
  date: string;
  summary: string;
  text: string;
  markdown: string;
}

export interface PlaybookResult {
  playbook: Playbook;
  serviceId: string;
  dryRun: boolean;
  message: string;
}

export interface AuditEntry {
  id: string;
  at: string;
  serviceId: string;
  playbook: Playbook;
  outcome: "preview" | "started" | "completed" | "failed";
}

export interface OpsOverview {
  cards: HealthCard[];
  alerts: SlaAlert[];
  budgets: Budgets;
  digest: DailyDigest;
  audit: AuditEntry[];
}

export type OpsAction =
  | { action: "budgets"; budgets: Budgets }
  | { action: "acknowledge"; alertId: string }
  | { action: "playbook"; serviceId: string; playbook: Playbook; dryRun: boolean; confirmed?: true };
