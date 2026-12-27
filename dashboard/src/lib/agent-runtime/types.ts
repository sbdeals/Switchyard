import type { ContextCursor, ServiceContextNode, UnifiedContextSnapshot } from "../context-graph/types";
import type { ToolName } from "./tools/catalog";

export const DRIVER_IDS = ["codex-cli", "claude-code", "gemini-cli", "local-ollama", "openai-compatible"] as const;
export type RegistryDriverId = typeof DRIVER_IDS[number];
export type ConnectedDriverId = `ai-${string}` | `pool-${string}`;
export type AgentDriverId = RegistryDriverId | ConnectedDriverId | "builtin";

export function isRegistryDriver(value: unknown): value is RegistryDriverId {
  return DRIVER_IDS.some(id => id === value);
}

export function isAgentDriver(value: unknown): value is AgentDriverId {
  return isRegistryDriver(value) || value === "builtin" ||
    (typeof value === "string" && /^(?:ai|pool)-[0-9a-f]{32}$/.test(value));
}
export type ReadAction = "context.read" | "diagnosis.run" | "plan.propose";
export type TurnKind = "ask" | "diagnose" | "plan";

export interface AgentDriverSpec {
  id: AgentDriverId;
  name: string;
  authMode: "subscription" | "local" | "custom";
  authDescription: string;
  capabilities: readonly ReadAction[];
}

export interface DriverAvailability {
  available: boolean;
  detail: string;
}

export const builtinDriver: AgentDriverSpec & DriverAvailability = {
  id: "builtin",
  name: "Built-in analyzer",
  authMode: "local",
  authDescription: "Runs on the dashboard",
  available: true,
  detail: "No external requests.",
  capabilities: ["context.read", "diagnosis.run", "plan.propose"],
};

type ServiceObservation = Pick<ServiceContextNode, "status" | "health">;

export interface DriverInput {
  tools?: true;
  observations?: readonly { name: ToolName; text: string; ok: boolean }[];
  kind: TurnKind;
  prompt: string;
  snapshot: UnifiedContextSnapshot;
  history: readonly string[];
  focus?: "clarify" | { serviceId: string; previous?: ServiceObservation };
  plan?: Pick<ProposedAction, "kind" | "targetName" | "risk">;
}

export interface DriverResult {
  call?: ToolRequest;
  text: string;
  source: "builtin" | "external";
}

export interface AgentScope {
  projectId: string;
  environmentId?: string;
}

export type MutationKind = "service.deploy" | "service.restart" | "env.update" | "blueprint.apply";
export type TurnRequest = {
  tools?: true;
  tool?: ToolRequest;
  expectedDriverId?: AgentDriverId;
  /** Client-generated UUID, reused only for retries of this exact request. */
  requestId?: string;
  kind: TurnKind;
  prompt?: string;
  runNow?: true;
  settingsRevision?: string;
  targetServiceId?: string;
  action?: MutationKind;
  envKey?: string;
  referenceScope?: "project" | "environment";
  referenceKey?: string;
  templateId?: string;
};

export interface DiagnosisArtifact {
  id: string;
  kind: ReadAction;
  graphRevision: string;
  summary: string;
  serviceIds: string[];
}

export interface AgentTurn {
  manual?: true;
  tools?: ToolCallRecord[];
  id: string;
  requestId?: string;
  /** Keyed fingerprint, including fields hidden by prompt redaction. */
  requestFingerprint?: string;
  kind: TurnKind;
  driverId: AgentDriverId;
  source: DriverResult["source"];
  createdAt: string;
  cursor: ContextCursor;
  prompt: string;
  response: string;
  /** Local read context only. Never part of the handoff packet or an action. */
  readFocus?: ServiceObservation & { serviceId: string; binding: string };
  artifact: DiagnosisArtifact;
  approvalIds: string[];
}

export type ProposedAction = {
  idempotencyKey: string;
  graphRevision: string;
  stateVersion: string;
  targetId: string;
  targetName: string;
  environmentId: string;
  risk: "medium" | "high";
  diff: string;
} & (
  | { kind: "service.deploy" | "service.restart" }
  | { kind: "env.update"; envKey: string; referenceScope: "environment" | "project"; referenceKey: string }
  | { kind: "blueprint.apply"; templateVersion: string }
);

export type ApprovalDecision = "approve" | "reject";
export interface ToolRequest {
  name: ToolName;
  input: Record<string, unknown>;
}

export interface ToolCallRecord {
  /** ID resolved on the server for a successful delete_app request. */
  removedServiceId?: string;
  id: string;
  name: ToolName;
  status: ApprovalRecord["status"] | "denied";
  mode: "ask" | "allow" | "deny";
  /** Redacted review text. The execution payload is never read back from the client. */
  preview: string;
  actionDigest: string;
  graphRevision: string;
  settingsRevision: string;
  createdAt: string;
  expiresAt: string;
  decidedAt?: string;
  completedAt?: string;
  output?: string;
  secretField?: string;
}
export const RECEIPT_LIMIT = 100;
export interface ApprovalRecord {
  id: string;
  runNow?: true;
  action: ProposedAction;
  actionDigest: string;
  status: "pending_approval" | "approved" | "executed" | "failed" | "rejected";
  createdAt: string;
  expiresAt: string;
  decidedAt?: string;
  reason?: string;
  completedAt?: string;
}

export interface DriverHandoffPacket {
  readonly version: 1;
  readonly sessionId: string;
  readonly scope: AgentScope;
  readonly fromDriver: AgentDriverId;
  readonly toDriver: AgentDriverId;
  readonly createdAt: string;
  readonly cursor: ContextCursor;
  readonly summary: readonly string[];
  readonly openArtifacts: readonly DiagnosisArtifact[];
  readonly pendingApprovalIds: readonly string[];
  readonly digest: string;
}

export interface AgentSession extends AgentScope {
  /** Verified project owner, when reported by Dokploy. */
  organizationId?: string;
  id: string;
  createdAt: string;
  updatedAt: string;
  activeDriver: AgentDriverId;
  cursor: ContextCursor;
  /** Initial snapshot and one checkpoint per turn. No raw workspace or log archive. */
  snapshots: ContextCursor[];
  /** Membership needed to read any retained turn, including after handoff. */
  resources: { serviceId: string; environmentId: string; type: string }[];
  turns: AgentTurn[];
  handoffs: DriverHandoffPacket[];
  approvals: ApprovalRecord[];
}

export type TurnPhase = "context" | "driver" | "saving";
/** No provider text is emitted before redaction and a successful journal commit. */
export type AgentTurnEvent = AgentScope & { sessionId: string; requestId: string } & (
  | { type: "phase"; phase: TurnPhase; characters?: number }
  | { type: "result"; session: AgentSession; snapshot: UnifiedContextSnapshot; replayed?: true }
  | { type: "error"; status: number; error: string; code?: string }
);
