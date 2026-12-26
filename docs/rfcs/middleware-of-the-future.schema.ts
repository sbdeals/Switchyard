/**
 * Proposed Switchyard middleware v1 wire contracts. Type-only and JSON-shaped.
 * Validate untrusted bytes, limits, IDs, references, grants and transitions at runtime.
 * Timestamps are UTC ISO 8601. Every Ref is an opaque lookup key, never a bearer token.
 */
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json }
export type Digest = `sha256:${string}`
export type ContentId = `hmac-sha256:${string}`
export type SecretRef = `secret:${string}`
export type DataClassification = "public" | "internal" | "private" | "restricted-pii"
type NonEmpty<T> = readonly [T, ...T[]]
type Exportable = Extract<DataClassification, "public" | "internal">

/** Derive from the authenticated principal and the target workspace. */
export interface Scope {
  readonly tenantId: string
  readonly projectId: string
  readonly environmentId: string
}

/** W3C-sized, nonzero, lowercase hex IDs. Each delivery attempt gets a new span. */
export interface Trace {
  readonly traceId: string
  readonly spanId: string
  readonly parentSpanId?: string
}

/** Immutable logical message plus the current delivery's trace and failure metadata. */
export interface SwitchyardEnvelope<T extends Json = Json> extends Trace {
  readonly version: 1
  readonly scope: Scope
  readonly id: string
  readonly schema: `${string}@${number}`
  readonly graphRevision: string
  readonly occurredAt: string
  readonly dataClass: DataClassification
  /** Tenant-keyed address of the canonical payload, independent of attempts. */
  readonly contentId: ContentId
  readonly keyVersion: string
  readonly payload: T
  readonly provenance: {
    readonly sourceNodeId: string
    readonly sourceEventId: string
    readonly parentEnvelopeIds: readonly string[]
    readonly replayOfSpanId?: string
    readonly trust: "data-only"
  }
  /** Paths use JSON Pointer. The original object stays outside the projection. */
  readonly redaction: {
    readonly policyRevision: string
    readonly omitted: readonly string[]
    readonly masked: readonly string[]
  }
  readonly deadLetter?: {
    readonly wireId: string
    readonly attempt: number
    readonly failedAt: string
    readonly code: "schema" | "policy" | "expired" | "exhausted" | "uncertain"
    readonly evidenceRef: string
    readonly expiresAt: string
  }
}

/** Connection IDs and credential bindings come from the operator's registry. */
export type AdapterSpec =
  | { readonly kind: "email"; readonly transport: "imap" | "smtp" | "webhook"
      readonly mailboxRef: string; readonly credential: SecretRef }
  | { readonly kind: "webhook"; readonly routeId: string; readonly signingKey: SecretRef
      readonly maxBytes: number; readonly replayWindowSec: number }
  | { readonly kind: "file-drop"; readonly source: "s3" | "local" | "drive"
      readonly rootRef: string; readonly credential?: SecretRef }
  | { readonly kind: "mqtt-iot"; readonly bridge: "home-assistant" | "mqtt"
      readonly bridgeRef: string; readonly topic: string; readonly credential: SecretRef
      readonly direction: "observe" | "command" }
  | { readonly kind: "chat"; readonly channel: "slack" | "sms"
      readonly channelRef: string; readonly credential: SecretRef }
  | { readonly kind: "cron"; readonly expression: string; readonly timeZone: string
      readonly misfire: "skip" | "coalesce" }

/** Health is a windowed assessment. A quiet source can be perfectly healthy. */
export type WireHealthStatus =
  | "unknown" | "idle" | "healthy" | "degraded" | "stalled" | "failed" | "paused"

/** Append-only transition in the scoped stream. No payloads or raw exception text. */
export interface WireTraceEvent extends Trace {
  readonly scope: Scope
  readonly sequence: number
  readonly at: string
  readonly graphRevision: string
  readonly wireId: string
  readonly envelopeId: string
  readonly dataClass: DataClassification
  readonly attempt: number
  readonly phase: "queued" | "leased" | "acked" | "retry" | "dead-letter" | "held" | "replayed"
  readonly health: WireHealthStatus
  readonly durationMs?: number
  readonly reasonCode?: string
  readonly deploymentId?: string
  readonly evidenceRefs: readonly string[]
}

/** Drivers run in the user's trust domain. They cannot supply workload API credentials. */
type SubscriptionDriver =
  | { readonly kind: "claude-code"; readonly auth: "native-claude"
      readonly transport: "user-mcp" | "stream-json" }
  | { readonly kind: "codex-cli"; readonly auth: "native-chatgpt"
      readonly transport: "app-server" | "exec-json" }
  | { readonly kind: "gemini-cli"; readonly auth: "licensed-google"
      readonly transport: "stream-json" }

type LocalDriver =
  | { readonly kind: "local-ollama"; readonly workerId: string; readonly model: string }
  | { readonly kind: "local-vllm"; readonly workerId: string; readonly model: string
      readonly toolParser: string }

/** Select one installed protocol and authentication mode per turn. */
export type AgentDriverSpec = SubscriptionDriver | LocalDriver
export type AgentCapability = "context.read" | "trace.read" | "patch.propose" | "plan.propose" | "test.run"

/** Bind every page of a projection to its audience and the revision of its grant. */
export interface ContextCursor {
  readonly snapshotId: string
  readonly viewId: string
  readonly sequence: number
  readonly policyRevision: string
  readonly graphRevision: string
}

type Observation<T> =
  | { readonly state: "fresh" | "stale"; readonly sampledAt: string; readonly value: T }
  | { readonly state: "unavailable" | "unsupported" }

/** A filtered view of one logical project graph, never the original workspace response. */
export interface UnifiedContextSnapshot extends ContextCursor {
  readonly scope: Scope
  readonly asOf: string
  readonly repositories: readonly {
    readonly repoId: string
    readonly branch: string
    readonly commit: string
    readonly diffRef?: string
  }[]
  readonly services: readonly {
    readonly serviceId: string
    readonly nodeId: string
    readonly kind: "application" | "database" | "compose"
    readonly name: string
    readonly appName: string
    readonly deploymentId?: string
    readonly envShape: readonly {
      readonly name: string
      readonly scope: "project" | "environment" | "service"
    }[]
    readonly pending: { readonly count: number; readonly revision: string } | "unavailable" | "no-baseline"
    readonly health: Observation<"running" | "degraded" | "checking" | "not-running">
    readonly container: Observation<{ readonly cpuPercent: number; readonly memoryBytes: number }>
    readonly http: Observation<{ readonly requests: number; readonly p95Ms: number; readonly errors5xx: number }>
  }[]
  readonly nodes: readonly { readonly id: string; readonly kind: BlueprintNode["kind"] }[]
  readonly wires: readonly (BlueprintWire | {
    readonly kind: "inferred"; readonly from: string; readonly to: string
  })[]
  readonly evidence: readonly {
    readonly source: "traefik" | "container"
    readonly serviceId: string
    readonly dataClass: DataClassification
    readonly log: Observation<{ readonly redactedRef: string; readonly traceId?: string }>
  }[]
  readonly traces: readonly WireTraceEvent[]
  readonly dashboards: readonly {
    readonly nodeId: string; readonly revision: string; readonly panelIds: readonly string[]
  }[]
}

/** Cloud-facing sessions can only receive approved public or internal projections. */
export type AgentSessionSpec = {
  readonly sessionId: string
  readonly scope: Scope
  readonly actorId: string
  readonly role: "architect" | "implementer" | "extractor" | "diagnostician"
  readonly cursor: ContextCursor
  readonly objectiveRef: string
  readonly capabilities: readonly AgentCapability[]
  readonly maxTurns: number
  readonly expiresAt: string
} & (
  | { readonly driver: SubscriptionDriver; readonly maxDataClass: Exportable }
  | { readonly driver: LocalDriver; readonly maxDataClass: DataClassification }
)

/** An immutable, re-authorized checkpoint. No transcripts, tokens or reusable approvals. */
export interface AgentHandoffPacket {
  readonly version: 1
  readonly scope: Scope
  readonly fromSessionId: string
  readonly toSessionId: string
  readonly source: ContextCursor
  readonly destination: ContextCursor
  readonly checkpointSequence: number
  readonly objectiveRef: string
  readonly decisionRefs: readonly string[]
  readonly patches: readonly { readonly repoId: string; readonly baseCommit: string; readonly diff: Digest }[]
  readonly testResultRefs: readonly string[]
  readonly outstandingEffectIds: readonly string[]
  readonly nextStepRefs: readonly string[]
  readonly digest: Digest
}

/** A tailnet is a transport. Membership alone conveys no authorization. */
export type PrivacyBoundary = "local-only" | "private-mesh" | "cloud-opt-in"
type LocalId = `local:${string}`
type PrivateId = LocalId | `tailnet:${string}`
type ProviderId = PrivateId | `cloud:${string}`
type ModelFeature = "chat" | "tools" | "json" | "vision" | "stream"

/** Static enrollment record. Compare with fresh worker heartbeats before dispatch. */
export type ComputeProviderSpec = {
  readonly model: string
  readonly features: NonEmpty<ModelFeature>
  readonly contextTokens: number
  readonly maxParallel: number
} & (
  | { readonly kind: "ollama" | "vllm"; readonly id: PrivateId; readonly workerId: string
      readonly modelDigest: Digest; readonly minFreeMiB: number; readonly accelerator: "cpu" | "metal" | "cuda" }
  | { readonly kind: "cloud-api"; readonly id: `cloud:${string}`; readonly endpointRef: string
      readonly credential: SecretRef; readonly priceRevision: string }
)

/** Candidates are ordered preferences. Budgets cover the whole request, including retries. */
export type ComputeRoutePolicy = {
  readonly alias: string
  readonly requires: NonEmpty<ModelFeature>
  readonly deadlineMs: number
  readonly maxOutputTokens: number
  readonly maxCostMicrosUSD: number
  readonly maxAttempts: number
} & (
  | { readonly dataClass: DataClassification; readonly boundary: "local-only"; readonly candidates: NonEmpty<LocalId> }
  | { readonly dataClass: DataClassification; readonly boundary: "private-mesh"; readonly candidates: NonEmpty<PrivateId> }
  | { readonly dataClass: Exportable; readonly boundary: "cloud-opt-in"; readonly candidates: NonEmpty<ProviderId> }
)

/** A release reference resolves to a verified immutable artifact before approval. */
export type BlueprintNode = { readonly id: string } & (
  | { readonly kind: "adapter"; readonly placement: "managed" | "edge"; readonly spec: AdapterSpec }
  | { readonly kind: "compute-router"; readonly policy: ComputeRoutePolicy }
  | { readonly kind: "service"; readonly releaseRef: string; readonly replicas: number
      readonly ingress?: { readonly host: string; readonly port: number; readonly tls: "acme" | "tunnel" }
      readonly readinessPath?: `/${string}` }
  | { readonly kind: "database"; readonly engine: "redis"; readonly backup?: never }
  | { readonly kind: "database"; readonly engine: "postgres" | "mysql" | "mariadb" | "mongo"
      readonly backup?: { readonly destinationId: string; readonly schedule: string; readonly keep: number } }
  | { readonly kind: "dashboard"; readonly releaseRef: string; readonly panelIds: NonEmpty<string> }
  | { readonly kind: "approval"; readonly action: GuardedAction; readonly ttlSeconds: number }
)

/** References point from consumer to dependency. Flows point from producer to consumer. */
export type BlueprintWire = { readonly id: string; readonly from: string; readonly to: string } & (
  | { readonly kind: "reference"; readonly envKey: string
      readonly expression: `\${{${string}.${string}}}` }
  | { readonly kind: "flow"; readonly schema: SwitchyardEnvelope["schema"]
      readonly dataClass: DataClassification; readonly maxAttempts: number; readonly stallMs: number }
)

/** Desired state. Bind logical IDs to Dokploy IDs in a separate observed-state map. */
export interface BlueprintGraph {
  readonly version: 1
  readonly scope: Scope
  readonly revision: string
  readonly policyRevision: string
  readonly nodes: NonEmpty<BlueprintNode>
  readonly wires: readonly BlueprintWire[]
}

export type GuardedAction =
  | "send-message" | "device-command" | "ledger-write" | "spend" | "production-change"
  | "expose-service" | "destroy" | "restore" | "rotate-secret" | "replay"

/** Platform minimums apply even if a project omits them. Unknown operations are denied. */
export interface GuardrailPolicy {
  readonly scope: Scope
  readonly revision: string
  readonly allow: readonly AgentCapability[]
  readonly gates: Readonly<Record<GuardedAction, "human" | "deny">>
  readonly boundaries: {
    readonly public: PrivacyBoundary
    readonly internal: PrivacyBoundary
    readonly private: Exclude<PrivacyBoundary, "cloud-opt-in">
    readonly "restricted-pii": Exclude<PrivacyBoundary, "cloud-opt-in">
  }
  readonly dailyCostMicrosUSD: number
  readonly maxConcurrentTurns: number
  readonly allowedDestinations: readonly string[]
}

/** Single-use, expiring authorization over a canonical action and its preconditions. */
export type ApprovalGate = {
  readonly scope: Scope
  readonly id: string
  readonly action: GuardedAction
  readonly requesterId: string
  readonly targetId: string
  readonly effectId: string
  readonly actionDigest: Digest
  readonly policyRevision: string
  readonly expiresAt: string
} & (
  | { readonly state: "pending" | "expired" | "revoked" }
  | { readonly state: "approved" | "denied"; readonly reviewerId: string; readonly decidedAt: string }
  | { readonly state: "consumed"; readonly reviewerId: string; readonly decidedAt: string; readonly consumedAt: string }
)

/** Unknown metering must remain distinct from zero usage or zero cost. */
type Invocation = {
  readonly model: string
  readonly modelRevision: string | null
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number } | null
}

/** Append an intent and a separate outcome. Fingerprints cover sanitized data only. */
export type AuditRecord = {
  readonly scope: Scope
  readonly sequence: number
  readonly at: string
  readonly actorId: string
  readonly sessionId?: string
  readonly traceId?: string
  readonly operationId: string
  readonly gateId?: string
  readonly policyRevision: string
  readonly outcome: "intent" | "allowed" | "denied" | "succeeded" | "failed" | "uncertain"
  readonly reasonCode: string
  readonly evidenceDigest: Digest
  readonly previousHash: Digest | null
  readonly hash: Digest
} & (
  | (Invocation & { readonly kind: "driver-call"; readonly driver: AgentDriverSpec["kind"]
      readonly driverVersion: string })
  | (Invocation & { readonly kind: "compute-call"; readonly provider: ProviderId
      readonly costMicrosUSD: number | null })
  | { readonly kind: "mcp-call"; readonly tool: string }
  | { readonly kind: "decision" | "handoff" | "approval" | "deployment" | "delivery" | "effect"
      readonly targetId: string }
)
