/** Client-safe recovery data. Never put credentials or key material in these types. */
export type BackupKind = "postgres" | "redis" | "volume";

export interface ScheduleInput {
  id?: string;
  kind: BackupKind;
  target: string;
  cron: string;
  keep: number;
  enabled: boolean;
}

export interface BackupSchedule extends ScheduleInput {
  id: string;
  encryption: "AES-256-GCM";
  checksum: "SHA-256";
  nextRun: string | null;
  lastRun: string | null;
  status: "waiting" | "running" | "verified" | "failed";
  retained: number;
  latest?: { id: string; timestamp: string; sha256: string };
}

export type RotationAction = "generate" | "dual-key" | "verify" | "cutover" | "revoke";
export interface RotationInput {
  /** Name of a Switchyard-managed key, never its value. */
  name: string;
  action: RotationAction;
}

export interface Rotation {
  name: string;
  stage: "generated" | "dual-key" | "verified" | "cutover" | "revoked";
  activeVersion: number;
  updatedAt: string;
}

/** UTC ISO 8601 times. Each SHA-256 pair compares a manifest entry to a new scan. */
export interface BackupSegment {
  id: string;
  type: "snapshot" | "wal" | "incremental";
  parentId: string | null;
  start: string;
  end: string;
  bytes: number;
  sha256: string;
  observedSha256: string;
}

export interface RestoreInput {
  kind: BackupKind;
  targetTime: string;
  availableBytes: number;
  chain: BackupSegment[];
}

export interface RestoreReport {
  dryRun: true;
  ready: boolean;
  requiredBytes: number;
  availableBytes: number;
  segments: number;
  checks: { label: string; passed: boolean; detail: string }[];
}

export type AuditOutcome = "success" | "failure";
export type AuditAction = "schedule.save" | "schedule.remove" | "backup.run" | "restore.verify" |
  `rotation.${RotationAction}`;
export interface AuditEvent {
  sequence: number;
  timestamp: string;
  actor: string;
  action: AuditAction;
  target: string;
  outcome: AuditOutcome;
  metadata: { kind?: BackupKind; count?: number; version?: number };
  previousHash: string;
  hash: string;
}

export interface AuditFilter {
  query?: string;
  outcome?: string;
  action?: string;
}

export interface RecoverySnapshot {
  scope: string;
  schedules: BackupSchedule[];
  rotations: Rotation[];
  audit: AuditEvent[];
  auditIntact: boolean;
}

/** Trusted server adapter. Keep credentials and storage locations out of this interface. */
export interface BackupAdapter {
  create(scope: string, schedule: BackupSchedule, runId: string): Promise<{
    sha256: string;
    observedSha256: string;
  }>;
  remove(scope: string, schedule: BackupSchedule, runId: string): Promise<void>;
}
