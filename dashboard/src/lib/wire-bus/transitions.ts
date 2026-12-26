import type { WorkerRef } from "../compute-router/types";
import type { Delivery } from "./journal";
import type { WireFailureCode, WireHopStatus, WireTraceHop, WireTraceRecord } from "./types";
import { WireBusError } from "./validation";

const explanations: Record<WireFailureCode, string> = {
  LOCAL_COMPUTE_UNAVAILABLE: "No healthy local worker has a compatible free slot.",
  COMPUTE_UNAVAILABLE: "No compatible worker has a free slot.",
  BUDGET_EXCEEDED: "The estimate exceeds the remaining compute budget.",
  DELIVERY_FAILED: "Delivery failed.",
  STALLED: "Delivery stalled.",
  WORKER_LOST: "The worker did not complete its reservation.",
  SCHEMA_MISMATCH: "The receiver rejected the schema.",
};

interface Step {
  status: WireHopStatus;
  worker?: WorkerRef;
  code?: WireFailureCode;
  cost?: number;
  effect?: WireTraceHop["effect"];
}

export function requireHopCapacity(trace: WireTraceRecord, count: number) {
  if (trace.hops.length + count > 256) throw new WireBusError(409, "HOP_LIMIT_REACHED");
}

/** Each hop captures the attempt's own immutable trace context. */
export function append(trace: WireTraceRecord, step: Step, at: string): WireTraceRecord {
  const { traceId, spanId, parentSpanId, provenance } = trace.envelope;
  const previous = trace.hops.at(-1);
  const attempt = (previous?.attempt ?? 1) + (step.status === "replayed" ? 1 : 0);
  const hop: WireTraceHop = {
    traceId, spanId, parentSpanId, at, attempt, status: step.status,
    replayOfSpanId: provenance.replayOfSpanId, targetNodeId: trace.targetNodeId,
    durationMs: previous && previous.spanId === spanId ? Math.max(0, Date.parse(at) - Date.parse(previous.at)) : 0,
    workerId: step.worker?.id, workerKind: step.worker?.kind, locality: step.worker?.locality,
    budgetCostMicroUsd: step.cost, code: step.code, effect: step.effect,
  };
  requireHopCapacity(trace, 1);
  return { ...trace, hops: [...trace.hops, hop], status: step.status, updatedAt: at };
}

// Never copy a caller's error text, stack, evidence URL, or arbitrary code.
export function failureCode(value: unknown): WireFailureCode {
  return typeof value === "string" && Object.hasOwn(explanations, value)
    ? value as WireFailureCode : "DELIVERY_FAILED";
}

export function fail(delivery: Delivery, code: WireFailureCode, failedAt: string): Delivery {
  const { trace, deadLetter } = delivery;
  const { envelope, wireId } = trace;
  const { dataClass, id: envelopeId, traceId, spanId } = envelope;
  const attempt = trace.hops.at(-1)!.attempt;
  const evidenceRef = `trace:${traceId}:${spanId}`;
  const failed = trace.status === "failed" ? trace : append(trace, { status: "failed", code }, failedAt);
  return {
    ...delivery,
    trace: {
      ...append(failed, { status: "dead_lettered", code }, failedAt),
      envelope: {
        ...envelope,
        deadLetter: {
          wireId, attempt, failedAt, evidenceRef,
          code: code === "SCHEMA_MISMATCH" ? "schema" : code === "WORKER_LOST" ? "uncertain" : "policy",
          expiresAt: envelope.deadLetter?.expiresAt ?? new Date(Date.parse(failedAt) + 30 * 86400_000).toISOString(),
        },
      },
    },
    deadLetter: {
      envelopeId, wireId, attempt, failedAt, code, evidenceRef, dataClass,
      errorMessage: explanations[code], status: "pending",
      replayedCount: deadLetter?.replayedCount ?? 0, lastReplayedAt: deadLetter?.lastReplayedAt ?? null,
    },
  };
}
