import "server-only";
import { types } from "node:util";
import {
  getComputeRouter, isMicroUsd, isWorkerKind, type ComputeRouter, type RouteRequest, type WorkerRef,
} from "../compute-router";
import { allowsCloud, workerRef } from "../compute-router/policy";
import { ownRecord, projectEnvelope, replayEnvelope } from "./envelope";
import { conflict, defaultDirectory, ProjectJournal, projectPath, type Delivery } from "./journal";
import { serverSecret } from "./redaction";
import { canonicalExistingDir, withProjectLock } from "./storage";
import { append, fail, failureCode, requireHopCapacity } from "./transitions";
import type {
  DeadLetterEntry, DeliveryResult, Scope, ServiceWire, SwitchyardEnvelope, WireAccess, WireFilters, WireHopStatus, WireTraceRecord,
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
    && (access.environmentIds === undefined || (Array.isArray(access.environmentIds) && access.environmentIds.includes(environmentId)));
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
    this.baseDir = canonicalExistingDir(options.baseDir ?? defaultDirectory());
    this.secret = options.secret ?? serverSecret();
    this.maxTraces = options.maxTraces ?? 2_048;
    this.now = options.now ?? Date.now;
    requireValid(typeof this.secret === "string" && this.secret.trim()
      && Number.isSafeInteger(this.maxTraces) && this.maxTraces > 0 && this.maxTraces <= 16_384);
  }

  private transaction<T>(projectId: string, run: (journal: ProjectJournal) => T): T {
    const dir = projectPath(this.baseDir, projectId);
    return withProjectLock(dir, (previous, revision) => {
      if (!this.journal?.current(dir, previous)) this.journal = new ProjectJournal(dir, this.secret, this.maxTraces);
      const journal = this.journal;
      const value = run(journal);
      journal.revision = revision;
      return value;
    });
  }

  private at() { return new Date(this.now()).toISOString(); }

  ingestEnvelope(input: IngestOptions): DeliveryResult {
    const { wireId, targetNodeId = wireId, estimatedCostMicroUsd = 0, preferredWorkerKind, envelope: raw, defer } = ownRecord(input);
    requireValid(isWireId(wireId) && isWireId(targetNodeId) &&
      isMicroUsd(estimatedCostMicroUsd) && (defer === undefined || typeof defer === "boolean") &&
      (preferredWorkerKind === undefined || isWorkerKind(preferredWorkerKind)));
    const envelope = projectEnvelope(raw, this.secret);
    authorize(envelope.scope, input);
    return this.transaction(envelope.scope.projectId, journal => {
      const prior = journal.existing(wireId, envelope.idempotencyKey);
      if (prior) authorize(prior.trace.envelope.scope, input);
      journal.checkBinding(envelope);
      if (prior) {
        if (prior.trace.targetNodeId !== targetNodeId) throw conflict();
        return result(prior, true);
      }
      const at = this.at();
      const trace = append({ envelope, wireId, targetNodeId, status: "queued", hops: [], updatedAt: at },
        { status: "queued" }, at);
      const delivery = { trace, request: { estimatedCostMicroUsd, preferredWorkerKind } };
      journal.preflight(delivery);
      journal.makeRoom(envelope.id, this.now());
      if (!defer) return this.deliver(journal, delivery);
      journal.save(delivery);
      return result(delivery);
    });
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
      const skipped: Delivery = { ...delivery, trace: next, deadLetter: deadLetter && { ...deadLetter, status: "resolved" } };
      journal.save(skipped);
      return result(skipped);
    }
    const route = router.routeEnvelope({ id: envelope.id, dataClass: envelope.dataClass }, request);
    if (!route.allowed) return this.saveFailure(journal, delivery, route.code);
    const { reservation: { reservationId, fencingToken, workerId, envelopeId } } = route;
    let publishing = false;
    try {
      // Recheck the reservation at handoff. A rejected cloud preference must
      // never reach a local adapter as a provider hint, even on cold replay.
      const worker = workerRef(route.worker);
      if (worker.id !== workerId || envelope.id !== envelopeId ||
          (worker.locality !== "local" && !allowsCloud(envelope.dataClass))) {
        throw new Error("Invalid compute reservation.");
      }
      if (next.status !== "running") next = append(next, { status: "running", worker }, this.at());
      const cost = this.options.compute
        ? this.options.compute(structuredClone(worker), structuredClone(next.envelope), {
          estimatedCostMicroUsd: request.estimatedCostMicroUsd, preferredWorkerKind: worker.kind,
        })
        : request.estimatedCostMicroUsd;
      // A misconfigured async adapter must never emit an unhandled rejection.
      if (types.isPromise(cost)) void cost.catch(() => {});
      if (!isMicroUsd(cost)) throw new Error("Invalid settlement.");
      const done: Delivery = {
        ...delivery, trace: append(next, { status: "succeeded", worker, cost, effect: "committed" }, this.at()),
        deadLetter: deadLetter && { ...deadLetter, status: "replayed" },
      };
      router.commitReservation(reservationId, fencingToken, cost, () => {
        publishing = true;
        journal.save(done, targetNodeId);
      });
      return result(done);
    } catch (error) {
      try { router.releaseReservation(reservationId, fencingToken); } catch { /* Already fenced. */ }
      // Never overwrite a possibly published receipt with a failure record.
      if (publishing) throw error;
      const code = error instanceof Error && error.message === "BUDGET_EXCEEDED" ? "BUDGET_EXCEEDED" : "WORKER_LOST";
      return this.saveFailure(journal, { ...delivery, trace: { ...next, envelope } }, code);
    }
  }

  private saveFailure(journal: ProjectJournal, delivery: Delivery, code: unknown) {
    const failed = fail(delivery, failureCode(code), this.at());
    journal.save(failed);
    return result(failed);
  }

  recordHop(projectId: string, envelopeId: string, hop: { status: WireHopStatus; code?: string }): DeliveryResult {
    const { status, code } = ownRecord(hop);
    requireValid(isHopStatus(status));
    if (status === "replayed") return this.replayDeadLetter(projectId, envelopeId);
    if (status === "dead_lettered") {
      return this.deadLetterEnvelope(projectId, envelopeId, { code: code === undefined ? undefined : failureCode(code) });
    }
    return this.transaction(projectId, journal => {
      const delivery = journal.get(envelopeId);
      const { trace } = delivery;
      if (trace.status === status) return result(delivery, true);
      if (trace.status === "succeeded" || trace.status === "dead_lettered" || trace.status === "failed") throw conflict();
      // No direct success acknowledgment can bypass the compute or receipt checks.
      if (status === "succeeded") return this.deliver(journal, delivery);
      if (status === "queued") throw conflict();
      const next = append(trace, { status, code: status === "failed" ? failureCode(code) : undefined }, this.at());
      const updated = { ...delivery, trace: next };
      journal.save(updated);
      return result(updated);
    });
  }

  deadLetterEnvelope(projectId: string, envelopeId: string, failure: { code?: string; errorMessage?: string } = {}) {
    return this.transaction(projectId, journal => {
      const delivery = journal.get(envelopeId);
      if (delivery.deadLetter?.status === "pending") return result(delivery, true);
      return this.saveFailure(journal, delivery, failure.code ?? delivery.trace.hops.at(-1)?.code);
    });
  }

  replayDeadLetter(projectId: string, envelopeId: string, access: WireAccess = {}): DeliveryResult {
    return this.transaction(projectId, journal => {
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
    });
  }

  private matching(projectId: string, filters: WireFilters) {
    return this.transaction(projectId, journal => Array.from(journal.values())).filter(({ trace }) =>
      visible(trace.envelope.scope, filters)
      && (!filters.status || trace.status === filters.status)
      && (!filters.dataClass || trace.envelope.dataClass === filters.dataClass)
      && (!filters.wireId || trace.wireId === filters.wireId))
      .reverse().sort((a, b) => b.trace.updatedAt.localeCompare(a.trace.updatedAt));
  }

  /** Deduplicate retained routes before pagination can hide less frequent events.
   * Keep envelopes, payload projections, delivery IDs and worker metadata in the journal. */
  serviceWires(projectId: string, serviceId: string, access: WireAccess): ServiceWire[] {
    const wires = new Map<string, ServiceWire>();
    for (const { trace: { envelope, targetNodeId: target } } of this.matching(projectId, access)) {
      const source = envelope.provenance.sourceNodeId;
      if (source === target || (source !== serviceId && target !== serviceId)) continue;
      const { environmentId } = envelope.scope;
      const topic = envelope.schema.split("@", 1)[0];
      wires.set(JSON.stringify([environmentId, source, target, topic]), { projectId, environmentId, source, target, topic });
    }
    return [...wires.values()];
  }

  tracePage(projectId: string, filters: WireFilters = {}) {
    const matches = this.matching(projectId, filters);
    const entries = matches.flatMap(({ deadLetter }) => deadLetter ? [deadLetter] : []);
    entries.sort((a, b) => Number(b.status === "pending") - Number(a.status === "pending"));
    return structuredClone({
      traces: matches.slice(0, filters.limit).map(({ trace }) => trace),
      deadLetters: entries.slice(0, filters.limit),
      summary: {
        total: matches.length,
        pending: entries.filter(entry => entry.status === "pending").length,
        succeeded: matches.filter(({ trace }) => trace.status === "succeeded").length,
      },
    });
  }

  listTraces(projectId: string, filters: WireFilters = {}): WireTraceRecord[] {
    return this.tracePage(projectId, filters).traces;
  }

  listDeadLetters(projectId: string, filters: WireFilters = {}): DeadLetterEntry[] {
    return this.tracePage(projectId, filters).deadLetters;
  }

  summary(projectId: string, filters: WireFilters = {}) {
    return this.tracePage(projectId, { ...filters, limit: 0 }).summary;
  }
}

let singleton: WireBusStore | undefined;
export function getWireBusStore() {
  return singleton ??= new WireBusStore();
}

export function resetWireBusStore() { singleton = undefined; }
