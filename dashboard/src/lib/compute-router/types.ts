import type { PrivacyTier } from "../ai-nodes/catalog";
import type { DataClassification } from "../wire-bus/types";

export const WORKER_LOCALITY = Object.freeze({
  "local-ollama": "local",
  "local-vllm": "local",
  "tailscale-cluster": "local",
  "cloud-openai": "cloud",
  "cloud-anthropic": "cloud",
} as const);

export type WorkerKind = keyof typeof WORKER_LOCALITY;
export type WorkerLocality = (typeof WORKER_LOCALITY)[WorkerKind];
export type WorkerStatus = "online" | "degraded" | "offline";

/** A cloud provider cannot be enrolled as a local worker. */
export type WorkerRef = {
  [K in WorkerKind]: {
    readonly id: string;
    readonly kind: K;
    readonly locality: (typeof WORKER_LOCALITY)[K];
  };
}[WorkerKind];

export type ComputeWorker = WorkerRef & {
  readonly name: string;
  readonly endpoint: string;
  readonly models: readonly string[];
  readonly maxSlots: number;
  /** Slots occupied outside this router at enrollment. */
  readonly activeSlots: number;
  readonly status: WorkerStatus;
  readonly lastHeartbeatAt: string;
  readonly heartbeatTtlMs: number;
  readonly costPer1kTokensMicroUsd: number;
  readonly supportsDataClasses: readonly DataClassification[];
};

export interface SlotReservation {
  readonly reservationId: string;
  readonly workerId: string;
  readonly envelopeId: string;
  readonly fencingToken: number;
  readonly acquiredAt: string;
  readonly expiresAt: string;
  readonly estimatedCostMicroUsd: number;
}

export interface BudgetLedger {
  readonly budgetMicroUsd: number;
  readonly spentMicroUsd: number;
  readonly reservedMicroUsd: number;
  readonly remainingMicroUsd: number;
}

export type WorkerTelemetry = WorkerRef & Pick<ComputeWorker,
  "maxSlots" | "activeSlots" | "status" | "lastHeartbeatAt" | "heartbeatTtlMs" | "supportsDataClasses"
> & {
  readonly heartbeatExpired: boolean;
  readonly fencingToken: number;
};

export interface RouterStatus {
  readonly workers: readonly WorkerTelemetry[];
  readonly budget: BudgetLedger;
  readonly policy: { readonly localOnly: readonly ["private", "restricted-pii"] };
}

export interface RouteRequest {
  readonly estimatedCostMicroUsd: number;
  readonly preferredWorkerKind?: WorkerKind;
}

export interface RouteInput extends RouteRequest {
  readonly dataClass: DataClassification;
  /** Optional restriction for a dry run. Omitting it previews the live policy. */
  readonly privacyTier?: PrivacyTier;
}

export interface RouteDenial {
  readonly allowed: false;
  readonly code: "LOCAL_COMPUTE_UNAVAILABLE" | "COMPUTE_UNAVAILABLE" | "BUDGET_EXCEEDED";
  readonly reason: string;
  readonly deadLetterRecommended: true;
}

export type RoutePreview = RouteDenial | { readonly allowed: true; readonly worker: WorkerRef };
export type RouteDecision = RouteDenial | {
  readonly allowed: true;
  readonly worker: WorkerRef;
  readonly reservation: SlotReservation;
};
