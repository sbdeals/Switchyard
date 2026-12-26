import type { WorkerKind, WorkerLocality } from "../compute-router/types";

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
export type ContentId = `hmac-sha256:${string}`;
export type DataClassification = "public" | "internal" | "private" | "restricted-pii";

export interface Scope {
  readonly tenantId: string;
  readonly projectId: string;
  readonly environmentId: string;
}

export interface Trace {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
}

export interface RedactionManifest {
  readonly policyRevision: string;
  readonly omitted: readonly string[];
  readonly masked: readonly string[];
}

export interface SwitchyardEnvelope<T extends Json = Json> extends Trace {
  readonly version: 1;
  readonly scope: Scope;
  readonly id: string;
  readonly schema: `${string}@${number}`;
  readonly graphRevision: string;
  readonly occurredAt: string;
  readonly dataClass: DataClassification;
  readonly idempotencyKey: string;
  readonly contentId: ContentId;
  readonly keyVersion: string;
  readonly payload: T;
  readonly provenance: {
    readonly sourceNodeId: string;
    readonly sourceEventId: string;
    readonly parentEnvelopeIds: readonly string[];
    readonly replayOfSpanId?: string;
    readonly trust: "data-only";
  };
  readonly redaction: RedactionManifest;
  readonly deadLetter?: {
    readonly wireId: string;
    readonly attempt: number;
    readonly failedAt: string;
    readonly code: "schema" | "policy" | "expired" | "exhausted" | "uncertain";
    readonly evidenceRef: string;
    readonly expiresAt: string;
  };
}

export type WireHopStatus = "queued" | "running" | "succeeded" | "failed" | "dead_lettered" | "replayed";
export type WireFailureCode = "LOCAL_COMPUTE_UNAVAILABLE" | "COMPUTE_UNAVAILABLE" | "BUDGET_EXCEEDED"
  | "DELIVERY_FAILED" | "STALLED" | "WORKER_LOST" | "SCHEMA_MISMATCH";

export interface WireTraceHop extends Trace {
  readonly status: WireHopStatus;
  readonly attempt: number;
  readonly at: string;
  readonly replayOfSpanId?: string;
  readonly workerId?: string;
  readonly workerKind?: WorkerKind;
  readonly locality?: WorkerLocality;
  readonly budgetCostMicroUsd?: number;
  readonly durationMs?: number;
  readonly code?: WireFailureCode;
  readonly targetNodeId?: string;
  readonly effect?: "committed" | "skipped";
}

export interface WireTraceRecord {
  readonly envelope: SwitchyardEnvelope;
  readonly wireId: string;
  readonly targetNodeId: string;
  readonly status: WireHopStatus;
  readonly hops: readonly WireTraceHop[];
  readonly updatedAt: string;
}

/** Observed event route, independent of delivery attempts and schema versions. */
export interface ServiceWire {
  readonly projectId: string;
  readonly environmentId: string;
  readonly source: string;
  readonly target: string;
  readonly topic: string;
}

export interface DeadLetterEntry {
  readonly envelopeId: string;
  readonly wireId: string;
  readonly attempt: number;
  readonly failedAt: string;
  readonly code: WireFailureCode;
  readonly errorMessage: string;
  readonly evidenceRef: string;
  readonly dataClass: DataClassification;
  readonly replayedCount: number;
  readonly lastReplayedAt: string | null;
  readonly status: "pending" | "replayed" | "resolved";
}

export interface WireAccess {
  readonly tenantId?: string;
  readonly environmentIds?: readonly string[];
}

export interface WireFilters extends WireAccess {
  readonly status?: WireHopStatus;
  readonly dataClass?: DataClassification;
  readonly wireId?: string;
  readonly limit?: number;
}

export interface DeliveryResult {
  readonly trace: WireTraceRecord;
  readonly deadLetter?: DeadLetterEntry;
  readonly duplicate: boolean;
  readonly committed: boolean;
  readonly skipped: boolean;
}
