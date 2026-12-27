// Public projections only. No enrollment secrets, prompts or lease IDs in dashboard reads.
export type Role = "host" | "failover" | "pool" | "delegate";

export interface Machine {
  platform: string;
  arch: string;
  cpus: number;
  ramBytes: number;
  freeRamBytes: number;
  diskBytes: number;
  freeDiskBytes: number;
  gpu?: string;
  ip: string;
  docker: boolean;
  portable?: true;
  models: string[];
  slots: number;
}

export interface Device {
  id: string;
  name: string;
  status: "pending" | "online" | "offline" | "draining" | "expired" | "revoked";
  roles: Role[];
  projectIds: string[];
  expiresAt?: number;
  lastSeenAt: number;
  machine: Machine;
  fingerprint: string;
}

export interface Audit {
  at: number;
  actor: string;
  action: string;
  target: string;
}

type AppTask = { kind: "app"; image: string; port: number };
type AiTask = { kind: "ai"; model: string; prompt: string };
export type Task = AppTask | AiTask;

export interface Job {
  id: string;
  projectId: string;
  deviceId?: string;
  kind: Task["kind"];
  label: string;
  status: "queued" | "running" | "ready" | "failed" | "cancelled" | "done";
  url?: string;
  portable?: true;
  moving?: true;
  paused?: true;
  pooled?: true;
  savedAt?: number;
  savedBytes?: number;
  result?: string;
  error?: string;
  createdAt: number;
}

export interface DeviceSnapshot {
  inventory?: { automatic: boolean; checkedAt?: number };
  devices: Device[];
  jobs: Job[];
  audit: Audit[];
  projects: { projectId: string; name: string }[];
}

/** Returned only when an admin creates a code. The ID grants no access. */
export interface DeviceInvitation {
  code: string;
  expiresAt: number;
  deviceId: string;
}

interface DeviceGrant {
  deviceId: string;
  roles: Role[];
  projectIds: string[];
  ttlHours?: number;
}

export type DeviceAction =
  | { action: "invite" }
  | (DeviceGrant & { action: "approve" })
  | (DeviceGrant & { action: "configure"; keepExpiry?: true })
  | { action: "drain" | "revoke"; deviceId: string }
  | { action: "run"; projectId: string; deviceId?: string; task: Task; portable?: true }
  | { action: "move"; jobId: string; deviceId?: string }
  | { action: "request"; jobId: string; method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
      path: string; contentType?: string; body?: string }
  | { action: "resume"; jobId: string }
  | { action: "cancel"; jobId: string };

export interface RelayRequest {
  id: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

export interface RelayReply {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface Lease {
  jobId: string;
  leaseId: string;
  /** Only an internal connection check can set probe. Public jobs stay strict. */
  task: (AppTask & { portable?: true }) | (AiTask & { probe?: true });
  expiresAt: number;
  /** Relative to the start of the poll. Workers needn't trust synchronized clocks. */
  ttlMs: number;
}

export type Report = {
  jobId: string;
  leaseId: string;
} & (
  | { status: "ready"; port: number; lan?: boolean }
  | { status: "failed" }
  | { status: "done"; result: string }
);

export type WorkerAction =
  | { action: "join"; name: string; machine: Machine }
  | { action: "poll"; machine: Machine; reports: Report[] }
  | { action: "resume" }
  | { action: "leave" };

export interface PollResponse {
  status: Device["status"];
  fingerprint: string;
  leases: Lease[];
  pollAfterMs: number;
}
