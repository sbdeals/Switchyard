import "server-only";
import { randomUUID } from "node:crypto";
import { isAsyncFunction, isGeneratorFunction, isPromise, isProxy } from "node:util/types";
import type { DataClassification, SwitchyardEnvelope } from "../wire-bus/types";
import { isDataClass, isTimestamp, isWireId } from "../wire-bus/validation";
import { assertMicroUsd, optionalField, ownField, selectRoute, workerRef } from "./policy";
import type {
  ComputeWorker, RouteDecision, RouteInput, RoutePreview, RouteRequest, RouterStatus,
  SlotReservation, WorkerRef, WorkerStatus, WorkerTelemetry,
} from "./types";

export interface ComputeRouterOptions {
  readonly budgetMicroUsd: number;
  readonly workers?: readonly ComputeWorker[];
  readonly now?: () => number;
  readonly reservationTtlMs?: number;
}

type RoutingEnvelope = Pick<SwitchyardEnvelope, "id" | "dataClass">;
type WorkerRecord = Pick<ComputeWorker, "activeSlots" | "maxSlots" | "heartbeatTtlMs" |
  "lastHeartbeatAt" | "status" | "supportsDataClasses"> & WorkerRef;

interface WorkerState {
  worker: WorkerRecord;
  fencingToken: number;
  leases: Map<string, SlotReservation>;
}

function heartbeatExpired(worker: WorkerRecord, now: number): boolean {
  const age = now - Date.parse(worker.lastHeartbeatAt);
  return age < 0 || age >= worker.heartbeatTtlMs;
}

function isStatus(status: unknown): status is WorkerStatus {
  return status === "online" || status === "offline" || status === "degraded";
}

/**
 * One synchronous writer per dashboard process. The journal can publish
 * under a validated lease, with all router operations blocked until it returns.
 */
export class ComputeRouter {
  private readonly workers = new Map<string, WorkerState>();
  private readonly budgetMicroUsd: number;
  private spentMicroUsd = 0;
  // A token from one worker must never match a live lease on another.
  private lastFence = 0;
  private publishing = false;
  private readonly now: () => number;
  private readonly reservationTtlMs: number;

  constructor(options: ComputeRouterOptions) {
    if (isProxy(options)) throw new Error("Invalid router options.");
    this.budgetMicroUsd = ownField(options, "budgetMicroUsd");
    assertMicroUsd(this.budgetMicroUsd);
    const clock = optionalField(options, "now") ?? Date.now;
    // Even a dry run can observe expiry. Never resurrect a stale lease if
    // the wall clock subsequently moves backwards or becomes invalid.
    let latest = -Infinity;
    this.now = () => {
      const now = clock();
      if (!Number.isSafeInteger(now) || !Number.isFinite(new Date(now).getTime()) || now < latest) {
        throw new Error("Invalid router clock.");
      }
      latest = now;
      return now;
    };
    this.reservationTtlMs = optionalField(options, "reservationTtlMs") ?? 60_000;
    if (!Number.isSafeInteger(this.reservationTtlMs) || this.reservationTtlMs <= 0) throw new Error("Invalid lease TTL.");
    for (const worker of optionalField(options, "workers") ?? []) this.registerWorker(worker);
  }

  // Even getStatus() can reclaim a slot. Prohibit reentry while publishing.
  private requireIdle(): void {
    if (this.publishing) throw new Error("ROUTER_BUSY");
  }

  registerWorker(input: ComputeWorker): void {
    this.requireIdle();
    if (isProxy(input)) throw new Error("Invalid compute worker.");
    const ref = workerRef(input);
    assertMicroUsd(ownField(input, "costPer1kTokensMicroUsd"));
    const maxSlots = ownField(input, "maxSlots");
    const activeSlots = ownField(input, "activeSlots");
    const heartbeatTtlMs = ownField(input, "heartbeatTtlMs");
    const lastHeartbeatAt = ownField(input, "lastHeartbeatAt");
    const status = ownField(input, "status");
    const classes = ownField(input, "supportsDataClasses");
    if (!Number.isSafeInteger(maxSlots) || maxSlots <= 0 ||
        !Number.isSafeInteger(activeSlots) || activeSlots < 0 || activeSlots > maxSlots ||
        !Number.isSafeInteger(heartbeatTtlMs) || heartbeatTtlMs <= 0 ||
        !isTimestamp(lastHeartbeatAt) || !isStatus(status) || isProxy(classes) || !Array.isArray(classes)) {
      throw new Error("Invalid compute worker.");
    }
    const supportsDataClasses: DataClassification[] = [];
    for (let i = 0; i < classes.length; i++) {
      const dataClass = ownField(classes, i);
      if (!isDataClass(dataClass)) throw new Error("Invalid worker capability.");
      supportsDataClasses.push(dataClass);
    }
    const worker = { ...ref, maxSlots, activeSlots, heartbeatTtlMs, lastHeartbeatAt, status, supportsDataClasses };
    const previous = this.workers.get(worker.id);
    if (previous) {
      this.snapshot(this.now(), true);
      if (previous.leases.size || previous.worker.kind !== worker.kind) throw new Error("Worker ID in use.");
    }
    this.workers.set(worker.id, { worker, fencingToken: previous?.fencingToken ?? 0, leases: new Map() });
  }

  heartbeat(workerId: string, status: WorkerStatus = "online", activeSlots?: number): void {
    this.requireIdle();
    const state = this.workers.get(workerId);
    if (!state || !isStatus(status)) throw new Error("Invalid heartbeat.");
    const now = this.now();
    // Reclaim before refreshing, even if nobody checked status during the outage.
    this.snapshot(now, true);
    const external = activeSlots ?? state.worker.activeSlots;
    const held = status === "offline" ? 0 : state.leases.size;
    if (!Number.isSafeInteger(external) || external < 0 || external > state.worker.maxSlots - held) {
      throw new Error("Invalid worker capacity.");
    }
    if (status === "offline") state.leases.clear();
    state.worker = { ...state.worker, status, activeSlots: external, lastHeartbeatAt: new Date(now).toISOString() };
  }

  /** Derive holds from live leases so previews never mutate slots or budget. */
  private snapshot(now: number, reclaim: boolean): RouterStatus {
    let reservedMicroUsd = 0;
    const workers: WorkerTelemetry[] = [];
    for (const { worker, leases, fencingToken } of this.workers.values()) {
      const expired = heartbeatExpired(worker, now);
      let activeSlots = worker.activeSlots;
      for (const lease of leases.values()) {
        if (expired || now >= Date.parse(lease.expiresAt)) {
          if (reclaim) leases.delete(lease.reservationId);
          continue;
        }
        activeSlots++;
        reservedMicroUsd += lease.estimatedCostMicroUsd;
      }
      workers.push({
        ...workerRef(worker), fencingToken, activeSlots, maxSlots: worker.maxSlots,
        status: expired ? "offline" : worker.status, heartbeatExpired: expired,
        heartbeatTtlMs: worker.heartbeatTtlMs, lastHeartbeatAt: worker.lastHeartbeatAt,
        supportsDataClasses: [...worker.supportsDataClasses],
      });
    }
    const { budgetMicroUsd, spentMicroUsd } = this;
    const remainingMicroUsd = budgetMicroUsd - spentMicroUsd - reservedMicroUsd;
    return {
      workers, budget: { budgetMicroUsd, spentMicroUsd, reservedMicroUsd, remainingMicroUsd },
      policy: { localOnly: ["private", "restricted-pii"] },
    };
  }

  getStatus(): RouterStatus {
    this.requireIdle();
    return this.snapshot(this.now(), true);
  }

  previewRoute(input: RouteInput): RoutePreview {
    this.requireIdle();
    if (isProxy(input)) throw new Error("Invalid routing input.");
    return selectRoute(this.snapshot(this.now(), false), input);
  }

  routeEnvelope(envelope: RoutingEnvelope, request: RouteRequest): RouteDecision {
    return this.reserve(envelope, request);
  }

  /** Direct reservations are also constrained by the envelope's classification. */
  reserveSlot(workerId: string, envelope: RoutingEnvelope, estimatedCostMicroUsd: number): SlotReservation {
    if (!isWireId(workerId)) throw new Error("Invalid worker ID.");
    const result = this.reserve(envelope, { estimatedCostMicroUsd }, workerId);
    if (!result.allowed) throw new Error(result.code);
    return result.reservation;
  }

  private reserve(
    envelope: RoutingEnvelope,
    request: RouteRequest,
    workerId?: string,
  ): RouteDecision {
    this.requireIdle();
    if (isProxy(envelope) || isProxy(request)) throw new Error("Invalid routing input.");
    const id = ownField(envelope, "id");
    const dataClass = ownField(envelope, "dataClass");
    const estimatedCostMicroUsd = ownField(request, "estimatedCostMicroUsd");
    const preferredWorkerKind = optionalField(request, "preferredWorkerKind");
    if (!isWireId(id)) throw new Error("Invalid envelope ID.");
    const now = this.now();
    const decision = selectRoute(this.snapshot(now, true), { dataClass, estimatedCostMicroUsd, preferredWorkerKind }, workerId);
    if (!decision.allowed) return decision;
    const state = this.workers.get(decision.worker.id)!;
    const fencingToken = this.lastFence + 1;
    if (!Number.isSafeInteger(fencingToken)) throw new Error("Router fencing token exhausted.");
    const reservation: SlotReservation = Object.freeze({
      reservationId: randomUUID(), workerId: decision.worker.id, envelopeId: id, fencingToken,
      acquiredAt: new Date(now).toISOString(), expiresAt: new Date(now + this.reservationTtlMs).toISOString(),
      estimatedCostMicroUsd,
    });
    this.lastFence = fencingToken;
    state.fencingToken = fencingToken;
    state.leases.set(reservation.reservationId, reservation);
    return { ...decision, reservation };
  }

  commitReservation(
    reservationId: string, fencingToken: number, actualCostMicroUsd: number, beforeCommit?: () => void,
  ): void {
    assertMicroUsd(actualCostMicroUsd);
    this.settle(reservationId, fencingToken, actualCostMicroUsd, beforeCommit);
  }

  releaseReservation(reservationId: string, fencingToken: number): void {
    this.settle(reservationId, fencingToken, 0);
  }

  private publish(write: () => void): void {
    const invalid = () => new TypeError("Reservation publication must be synchronous.");
    if (typeof write !== "function" || isProxy(write) || isAsyncFunction(write) || isGeneratorFunction(write)) throw invalid();
    this.publishing = true;
    try {
      const result: unknown = write();
      if (isPromise(result)) {
        // A non-async wrapper can still return a rejected promise.
        void result.catch(() => {});
        throw invalid();
      }
      if (result != null && typeof (result as PromiseLike<unknown>).then === "function") throw invalid();
    } finally {
      this.publishing = false;
    }
  }

  private settle(reservationId: string, fencingToken: number, cost: number, beforeCommit?: () => void): void {
    this.requireIdle();
    const { budget } = this.snapshot(this.now(), true);
    for (const { leases } of this.workers.values()) {
      const held = leases.get(reservationId);
      if (!held || held.fencingToken !== fencingToken) continue;
      // Other concurrent slots keep their full reservations.
      if (cost > budget.remainingMicroUsd + held.estimatedCostMicroUsd) throw new Error("BUDGET_EXCEEDED");
      if (beforeCommit !== undefined) this.publish(beforeCommit);
      this.spentMicroUsd += cost;
      leases.delete(reservationId);
      return;
    }
    throw new Error("STALE_RESERVATION");
  }
}

// Only an actual heartbeat makes these definitions eligible for routing.
function defaultWorker(ref: WorkerRef, endpoint: string): ComputeWorker {
  return {
    ...ref, name: ref.id, endpoint, models: [], maxSlots: 1, activeSlots: 0,
    status: "offline", lastHeartbeatAt: new Date(0).toISOString(), heartbeatTtlMs: 15_000,
    costPer1kTokensMicroUsd: 0,
    supportsDataClasses: ref.locality === "local"
      ? ["public", "internal", "private", "restricted-pii"] : ["public", "internal"],
  };
}

const runtime = globalThis as typeof globalThis & { __switchyardComputeRouter?: ComputeRouter };

export function getComputeRouter(): ComputeRouter {
  if (Object.hasOwn(runtime, "__switchyardComputeRouter") && runtime.__switchyardComputeRouter) {
    return runtime.__switchyardComputeRouter;
  }
  const configured = process.env.SWITCHYARD_COMPUTE_BUDGET_MICRO_USD ?? "1000000";
  if (!/^\d+$/.test(configured)) throw new Error("Invalid compute budget.");
  runtime.__switchyardComputeRouter = new ComputeRouter({
    budgetMicroUsd: Number(configured),
    workers: [
      defaultWorker({ id: "local-ollama", kind: "local-ollama", locality: "local" }, "http://127.0.0.1:11434"),
      defaultWorker({ id: "local-vllm", kind: "local-vllm", locality: "local" }, "http://127.0.0.1:8000"),
      defaultWorker({ id: "tailscale-cluster", kind: "tailscale-cluster", locality: "local" }, "http://cluster.invalid"),
      defaultWorker({ id: "cloud-openai", kind: "cloud-openai", locality: "cloud" }, "https://api.openai.com/v1"),
      defaultWorker({ id: "cloud-anthropic", kind: "cloud-anthropic", locality: "cloud" }, "https://api.anthropic.com/v1"),
    ],
  });
  return runtime.__switchyardComputeRouter;
}

export function resetComputeRouter(router?: ComputeRouter): void {
  runtime.__switchyardComputeRouter = router;
}
