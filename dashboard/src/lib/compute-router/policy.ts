import { isDataClass, isWireId } from "../wire-bus/validation";
import { WORKER_LOCALITY, type RouteInput, type RoutePreview, type RouterStatus, type WorkerKind, type WorkerRef } from "./types";

export function isWorkerKind(value: unknown): value is WorkerKind {
  return typeof value === "string" && Object.hasOwn(WORKER_LOCALITY, value);
}

export function assertMicroUsd(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("Expected nonnegative integer micro-USD.");
}

/** Explicit allowlist. Enrollment details and credentials stay out of projections. */
export function workerRef({ id, kind, locality }: WorkerRef): WorkerRef {
  if (!isWireId(id) || !isWorkerKind(kind) || WORKER_LOCALITY[kind] !== locality) throw new Error("Invalid worker identity.");
  return { id, kind, locality } as WorkerRef;
}

/** All selection, including explicit reservations and previews, passes through this gate. */
export function selectRoute({ workers, budget }: RouterStatus, input: RouteInput, workerId?: string): RoutePreview {
  const { dataClass, estimatedCostMicroUsd, preferredWorkerKind } = input;
  const localOnly = dataClass === "private" || dataClass === "restricted-pii";
  if (!isDataClass(dataClass)) throw new Error("Invalid data class.");
  if (preferredWorkerKind !== undefined && !isWorkerKind(preferredWorkerKind)) throw new Error("Invalid worker kind.");
  assertMicroUsd(estimatedCostMicroUsd);

  // Never trust a locality label in isolation, even for a targeted retry.
  const eligible = workers.filter(worker =>
    isWorkerKind(worker.kind) && WORKER_LOCALITY[worker.kind] === worker.locality &&
    (!localOnly || worker.locality === "local") &&
    (workerId === undefined || worker.id === workerId) &&
    worker.supportsDataClasses.includes(dataClass) && !worker.heartbeatExpired &&
    worker.status === "online" && worker.activeSlots < worker.maxSlots);
  const selected = eligible.find(worker => worker.kind === preferredWorkerKind)
    ?? eligible.find(worker => worker.locality === "local")
    ?? eligible[0];
  if (!selected) {
    return {
      allowed: false,
      code: localOnly ? "LOCAL_COMPUTE_UNAVAILABLE" : "COMPUTE_UNAVAILABLE",
      reason: localOnly ? "No healthy local worker has a compatible free slot." : "No compatible worker has a free slot.",
      deadLetterRecommended: true,
    };
  }
  // Compare against the remainder so a large estimate can never overflow a sum.
  if (estimatedCostMicroUsd > budget.remainingMicroUsd) {
    return {
      allowed: false,
      code: "BUDGET_EXCEEDED",
      reason: "The estimate exceeds the remaining compute budget.",
      deadLetterRecommended: true,
    };
  }
  return { allowed: true, worker: workerRef(selected) };
}
