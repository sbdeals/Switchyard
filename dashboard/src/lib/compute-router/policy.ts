import { isPrivacyTier } from "../ai-nodes/catalog";
import { isDataClass, isWireId } from "../wire-bus/validation";
import { WORKER_LOCALITY, type RouteInput, type RoutePreview, type RouterStatus, type WorkerKind, type WorkerRef } from "./types";

/** A newly introduced class must stay local until explicitly cleared. */
export function allowsCloud(dataClass: RouteInput["dataClass"]): boolean {
  return dataClass === "public" || dataClass === "internal";
}

export function isWorkerKind(value: unknown): value is WorkerKind {
  return typeof value === "string" && Object.hasOwn(WORKER_LOCALITY, value);
}

export function isMicroUsd(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

export function assertMicroUsd(value: unknown): asserts value is number {
  if (!isMicroUsd(value)) throw new RangeError("Expected nonnegative integer micro-USD.");
}

// Policy inputs must be actual data, never inherited values or getters that
// can change between a routing check and its corresponding reservation.
export function ownField<T extends object, K extends keyof T>(input: T, key: K): T[K] {
  const property = Object.getOwnPropertyDescriptor(input, key);
  if (!property?.enumerable || !Object.hasOwn(property, "value")) throw new Error("Invalid router field.");
  return property.value;
}

export function optionalField<T extends object, K extends keyof T>(input: T, key: K): T[K] | undefined {
  return Object.hasOwn(input, key) ? ownField(input, key) : undefined;
}

/** Explicit allowlist. Enrollment details and credentials stay out of projections. */
export function workerRef(worker: WorkerRef): WorkerRef {
  const id = ownField(worker, "id");
  const kind = ownField(worker, "kind");
  const locality = ownField(worker, "locality");
  if (!isWireId(id) || !isWorkerKind(kind) || WORKER_LOCALITY[kind] !== locality) throw new Error("Invalid worker identity.");
  return { id, kind, locality } as WorkerRef;
}

/** All selection, including explicit reservations and previews, passes through this gate. */
export function selectRoute({ workers, budget }: RouterStatus, input: RouteInput, workerId?: string): RoutePreview {
  const dataClass = ownField(input, "dataClass");
  const estimatedCostMicroUsd = ownField(input, "estimatedCostMicroUsd");
  const preferredWorkerKind = optionalField(input, "preferredWorkerKind");
  const privacyTier = optionalField(input, "privacyTier");
  const remaining = ownField(budget, "remainingMicroUsd");
  if (!isDataClass(dataClass)) throw new Error("Invalid data class.");
  if (privacyTier !== undefined && !isPrivacyTier(privacyTier)) throw new Error("Invalid privacy tier.");
  const localOnly = !allowsCloud(dataClass) || privacyTier === "local";
  if (preferredWorkerKind !== undefined && !isWorkerKind(preferredWorkerKind)) throw new Error("Invalid worker kind.");
  assertMicroUsd(estimatedCostMicroUsd);
  assertMicroUsd(remaining);

  // Enrollment supplies neither a verified attestation nor a reviewed retention
  // policy. Even a healthy cloud worker cannot satisfy these specific goals.
  if (privacyTier === "tee" || privacyTier === "policy") {
    return {
      allowed: false, code: "COMPUTE_UNAVAILABLE", deadLetterRecommended: true,
      reason: localOnly ? "This data class must stay local." : "The requested cloud privacy goal cannot be verified.",
    };
  }

  // Use the same validated identity for filtering, ranking and dispatch.
  // Telemetry must not be able to change locality after passing the gate.
  const eligible: WorkerRef[] = [];
  for (const worker of workers) {
    const ref = workerRef(worker);
    if (localOnly && ref.locality !== "local") continue;
    if (workerId !== undefined && ref.id !== workerId) continue;
    if (worker.supportsDataClasses.includes(dataClass) && !worker.heartbeatExpired &&
        worker.status === "online" && worker.activeSlots < worker.maxSlots) eligible.push(ref);
  }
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
  if (estimatedCostMicroUsd > remaining) {
    return {
      allowed: false,
      code: "BUDGET_EXCEEDED",
      reason: "The estimate exceeds the remaining compute budget.",
      deadLetterRecommended: true,
    };
  }
  return { allowed: true, worker: selected };
}
