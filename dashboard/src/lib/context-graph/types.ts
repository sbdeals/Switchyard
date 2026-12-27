/** All fields are allowlisted. Never extend a Dokploy detail type in this projection. */
export interface ContextGraphOptions {
  projectId: string;
  environmentId?: string;
  includeLogs?: boolean;
}

export interface ContextCursor {
  snapshotId: string;
  viewId: string;
  sequence: number;
  policyRevision: string;
  graphRevision: string;
}

export interface EnvVarShape {
  key: string;
  scope: "project" | "environment" | "service";
  isPresent: boolean;
  isSecretLikely: boolean;
  maskedPreview: "[REDACTED]" | "[EMPTY]";
}

export interface DeploymentStatusSummary {
  status: "idle" | "running" | "completed" | "error" | "cancelled" | "unknown";
  createdAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export type PendingChangesSummary =
  | { status: "available"; count: number; revision: string }
  | { status: "unavailable"; count: null };

export interface ServiceContextNode {
  trust: "data-only";
  serviceId: string;
  name: string;
  appName: string;
  kind: "application" | "database" | "compose";
  engine?: "postgres" | "mysql" | "mariadb" | "mongo" | "redis";
  environmentId: string;
  status: Exclude<DeploymentStatusSummary["status"], "completed"> | "done" | "not-running" | "degraded" | "checking";
  health: "running" | "degraded" | "checking" | "not-running" | "unavailable";
  domains: string[];
  dockerImage: string | null;
  sourceType: string | null;
  deployments: DeploymentStatusSummary[];
  envShape: EnvVarShape[];
  pending: PendingChangesSummary;
}

export interface ContextEdge {
  /** Directed from consumer to dependency. */
  source: string;
  target: string;
  kind: "reference" | "inferred" | "dependency";
}

export interface SanitizedLogExcerpt {
  serviceId: string;
  source: "container";
  trust: "data-only";
  lines: string[];
  truncated: boolean;
}

export interface UnifiedContextSnapshot extends ContextCursor {
  cursor: ContextCursor;
  scope: { projectId: string; environmentId?: string };
  asOf: string;
  services: ServiceContextNode[];
  edges: ContextEdge[];
  pendingChanges: PendingChangesSummary;
  logs: SanitizedLogExcerpt[];
}
