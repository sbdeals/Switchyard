import "server-only";
import {
  getComputeRouter, isWorkerKind, type ComputeRouter, type RouteRequest, type WorkerRef,
} from "../compute-router";
import { projectEnvelope, replayEnvelope } from "./envelope";
import { conflict, defaultDirectory, ProjectJournal, projectPath, type Delivery } from "./journal";
import { serverSecret } from "./redaction";
import { append, fail, failureCode, requireHopCapacity } from "./transitions";
import type {
  DeadLetterEntry, DeliveryResult, Scope, SwitchyardEnvelope, WireAccess, WireFilters, WireHopStatus, WireTraceRecord,
} from "./types";
import { isHopStatus, isWireId, requireValid, WireBusError } from "./validation";

export interface WireStoreOptions {
  baseDir?: string;
  secret?: string;
  maxTraces?: number;
  router?: ComputeRouter;
  now?: () => number;
  /** Synchronous compute adapter. Receives only the projection and returns metered micro-USD.
   * The journal owns the downstream write. Adapters must have no business side effects. */
  compute?: (worker: WorkerRef, envelope: SwitchyardEnvelope, request: RouteRequest) => number;
}

export interface IngestOptions extends Partial<RouteRequest>, WireAccess {
  envelope: unknown;
  wireId: string;
  targetNodeId?: string;
  /** For an internal producer with a separate consumer. HTTP intake always routes immediately. */
  defer?: boolean;
}

function visible({ tenantId, environmentId }: Scope, access: WireAccess) {
  return (access.tenantId === undefined || access.tenantId === tenantId)
    && (access.environmentIds === undefined || access.environmentIds.includes(environmentId));
}

function authorize(scope: Scope, access: WireAccess) {
  if (!visible(scope, access)) throw new WireBusError(403, "FORBIDDEN");
}

function result({ trace, deadLetter }: Delivery, duplicate = false): DeliveryResult {
  const effect = trace.hops.at(-1)?.effect;
  return structuredClone({
    trace, deadLetter, duplicate,
    committed: !duplicate && effect === "committed", skipped: duplicate || effect === "skipped",
  });
}

export class WireBusStore {
  private journal?: ProjectJournal;
  private readonly baseDir: string;
  private readonly secret: string;
  private readonly maxTraces: number;
  private readonly now: () => number;

  constructor(private readonly options: WireStoreOptions = {}) {
    this.baseDir = options.baseDir ?? defaultDirectory();
    this.secret = options.secret ?? serverSecret();
    this.maxTraces = options.maxTraces ?? 2_048;
    this.now = options.now ?? Date.now;
    requireValid(this.secret && Number.isSafeInteger(this.maxTraces) && this.maxTraces > 0 && this.maxTraces <= 16_384);
  }

  // Keep only one project's working set resident. A project switch or another
  // writer's atomic replacement invalidates the index.
  private open(projectId: string) {
    const dir = projectPath(this.baseDir, projectId);
    if (!this.journal?.current(dir)) this.journal = new ProjectJournal(dir, this.secret, this.maxTraces);
    return this.journal;
  }

  private at() { return new Date(this.now()).toISOString(); }

  ingestEnvelope(input: IngestOptions): DeliveryResult {
    const { wireId, targetNodeId = wireId, estimatedCostMicroUsd = 0, preferredWorkerKind } = input;
    requireValid(isWireId(wireId) && isWireId(targetNodeId) &&
      Number.isSafeInteger(estimatedCostMicroUsd) && estimatedCostMicroUsd >= 0 &&
      (preferredWorkerKind === undefined || isWorkerKind(preferredWorkerKind)));
    const envelope = projectEnvelope(input.envelope, this.secret);
    authorize(envelope.scope, input);
    const journal = this.open(envelope.scope.projectId);
    const prior = journal.existing(wireId, envelope.idempotencyKey);
    if (prior) {
      const existing = prior.trace.envelope;
      authorize(existing.scope, input);
      if (existing.scope.environmentId !== envelope.scope.environmentId ||
          existing.contentId !== envelope.contentId || existing.dataClass !== envelope.dataClass ||
          existing.schema !== envelope.schema || prior.trace.targetNodeId !== targetNodeId) throw conflict();
      return result(prior, true);
    }
    const at = this.at();
    const trace = append({ envelope, wireId, targetNodeId, status: "queued", hops: [], updatedAt: at },
      { status: "queued" }, at);
    const delivery = { trace, request: { estimatedCostMicroUsd, preferredWorkerKind } };
    journal.preflight(delivery);
    journal.makeRoom(envelope.id, this.now());
    if (!input.defer) return this.deliver(journal, delivery);
    journal.save(delivery);
    return result(delivery);
  }

  private deliver(journal: ProjectJournal, delivery: Delivery): DeliveryResult {
    const { trace, request, deadLetter } = delivery;
    const { envelope, targetNodeId } = trace;
    const router = this.options.router ?? getComputeRouter();
    const alreadyWritten = journal.committed(envelope.idempotencyKey, targetNodeId);
    requireHopCapacity(trace, alreadyWritten ? 1 : 3);
    journal.preflight(delivery);
    let next: WireTraceRecord = { ...trace, envelope: { ...envelope, deadLetter: undefined } };
    if (alreadyWritten) {
      // Re-evaluate current policy for replay, but never spend or invoke a
      // worker to recover a receipt for an already completed business write.
      router.previewRoute({ ...request, dataClass: envelope.dataClass });
      next = append(next, { status: "succeeded", effect: "skipped", cost: 0 }, this.at());
    } else {
      const route = router.routeEnvelope(next.envelope, request);
      if (!route.allowed) return this.saveFailure(journal, delivery, route.code);
      const { worker, reservation: { reservationId, fencingToken } } = route;
      let cost: number;
      try {
        if (next.status !== "running") next = append(next, { status: "running", worker }, this.at());
        cost = this.options.compute
          ? this.options.compute(structuredClone(worker), structuredClone(next.envelope), structuredClone(request))
          : request.estimatedCostMicroUsd;
        router.commitReservation(reservationId, fencingToken, cost);
      } catch (error) {
        try { router.releaseReservation(reservationId, fencingToken); } catch { /* Already fenced. */ }
        const code = error instanceof Error && error.message === "BUDGET_EXCEEDED" ? "BUDGET_EXCEEDED" : "WORKER_LOST";
        return this.saveFailure(journal, { ...delivery, trace: { ...next, envelope } }, code);
      }
      next = append(next, { status: "succeeded", worker, cost, effect: "committed" }, this.at());
    }
    const done: Delivery = {
      ...delivery, trace: next,
      deadLetter: deadLetter && { ...deadLetter, status: alreadyWritten ? "resolved" : "replayed" },
    };
    journal.save(done, alreadyWritten ? undefined : targetNodeId);
    return result(done);
  }

  private saveFailure(journal: ProjectJournal, delivery: Delivery, code: unknown) {
    const failed = fail(delivery, failureCode(code), this.at());
    journal.save(failed);
    return result(failed);
  }

  recordHop(projectId: string, envelopeId: string, hop: { status: WireHopStatus; code?: string }): DeliveryResult {
    requireValid(isHopStatus(hop.status));
    if (hop.status === "replayed") return this.replayDeadLetter(projectId, envelopeId);
    if (hop.status === "dead_lettered") return this.deadLetterEnvelope(projectId, envelopeId, hop);
    const journal = this.open(projectId);
    const delivery = journal.get(envelopeId);
    const { trace } = delivery;
    if (trace.status === hop.status) return result(delivery, true);
    if (trace.status === "succeeded" || trace.status === "dead_lettered" || trace.status === "failed") throw conflict();
    // No direct success acknowledgment can bypass the compute or receipt checks.
    if (hop.status === "succeeded") return this.deliver(journal, delivery);
    if (hop.status === "queued") throw conflict();
    const next = append(trace, { status: hop.status, code: hop.status === "failed" ? failureCode(hop.code) : undefined }, this.at());
    const updated = { ...delivery, trace: next };
    journal.save(updated);
    return result(updated);
  }

  deadLetterEnvelope(projectId: string, envelopeId: string, failure: { code?: string; errorMessage?: string } = {}) {
    const journal = this.open(projectId);
    const delivery = journal.get(envelopeId);
    if (delivery.deadLetter?.status === "pending") return result(delivery, true);
    return this.saveFailure(journal, delivery, failure.code ?? delivery.trace.hops.at(-1)?.code);
  }

  replayDeadLetter(projectId: string, envelopeId: string, access: WireAccess = {}): DeliveryResult {
    const journal = this.open(projectId);
    const delivery = journal.get(envelopeId);
    const { trace, deadLetter } = delivery;
    authorize(trace.envelope.scope, access);
    if (!deadLetter) throw new WireBusError(409, "NOT_DEAD_LETTERED");
    if (deadLetter.status !== "pending") return result(delivery, true);
    if (!trace.envelope.deadLetter || Date.parse(trace.envelope.deadLetter.expiresAt) <= this.now()) {
      throw new WireBusError(410, "REPLAY_EXPIRED");
    }
    const at = this.at();
    const replay = append({ ...trace, envelope: replayEnvelope(trace.envelope) }, { status: "replayed" }, at);
    return this.deliver(journal, {
      ...delivery, trace: replay,
      deadLetter: { ...deadLetter, replayedCount: deadLetter.replayedCount + 1, lastReplayedAt: at },
    });
  }

  private matching(projectId: string, filters: WireFilters) {
    return Array.from(this.open(projectId).values()).filter(({ trace }) =>
      visible(trace.envelope.scope, filters)
      && (!filters.status || trace.status === filters.status)
      && (!filters.dataClass || trace.envelope.dataClass === filters.dataClass)
      && (!filters.wireId || trace.wireId === filters.wireId))
      .reverse().sort((a, b) => b.trace.updatedAt.localeCompare(a.trace.updatedAt));
  }

  listTraces(projectId: string, filters: WireFilters = {}): WireTraceRecord[] {
    return structuredClone(this.matching(projectId, filters).slice(0, filters.limit).map(({ trace }) => trace));
  }

  listDeadLetters(projectId: string, filters: WireFilters = {}): DeadLetterEntry[] {
    const entries = this.matching(projectId, filters).flatMap(({ deadLetter }) => deadLetter ? [deadLetter] : []);
    entries.sort((a, b) => Number(b.status === "pending") - Number(a.status === "pending"));
    return structuredClone(entries.slice(0, filters.limit));
  }

  summary(projectId: string, filters: WireFilters = {}) {
    const matches = this.matching(projectId, filters);
    return {
      total: matches.length,
      pending: matches.filter(({ deadLetter }) => deadLetter?.status === "pending").length,
      succeeded: matches.filter(({ trace }) => trace.status === "succeeded").length,
    };
  }
}

let singleton: WireBusStore | undefined;
export function getWireBusStore() {
  return singleton ??= new WireBusStore();
}

export function resetWireBusStore() { singleton = undefined; }
