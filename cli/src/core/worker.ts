import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

import type { Lease, PollResponse, Report } from "../../../dashboard/src/lib/devices/types.js";
import { hostApp, hubImage, type Engine } from "./worker-apps.js";
import { inferenceText, inferLocal, modelName, type Provider } from "./worker-machine.js";
import { hostPortable, type Relay } from "./worker-portable.js";
import { UserError } from "./errors.js";

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
const fingerprint = z.string().regex(/^(?:[0-9A-F]{4}-){3}[0-9A-F]{4}$/);
export const enrollment = z.object({ deviceId: uuid, fingerprint, token: z.string().regex(/^sy_device_[\w-]{43}$/) }).strict();

const poll: z.ZodType<PollResponse> = z.object({
  status: z.enum(["pending", "online", "offline", "draining", "revoked", "expired"]),
  fingerprint, pollAfterMs: z.number().int().min(100).max(30_000),
  leases: z.array(z.object({
    jobId: uuid, leaseId: uuid, expiresAt: z.number().int().positive(), ttlMs: z.number().int().min(1).max(30_000),
    task: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("app"), image: z.string().refine(value => {
        try { hubImage(value); return true; } catch { return false; }
      }), port: z.number().int().min(1).max(65535), portable: z.literal(true).optional() }).strict(),
      z.object({ kind: z.literal("ai"), model: modelName, prompt: inferenceText, probe: z.literal(true).optional() }).strict(),
    ]),
  }).strict()).max(16),
}).strict();

type Slot = {
  lease: Lease;
  stop: AbortController;
  deadline?: NodeJS.Timeout;
  report?: Report;
  drain?: () => Promise<void>;
  finished?: Promise<void>;
};

export class WorkerLeases {
  private active = new Map<string, Slot>();
  private stopping = new Set<Promise<void>>();

  constructor(private readonly options: {
    fingerprint: string;
    slots: number;
    engine?: Engine;
    directApps?: boolean;
    lanIp?: string;
    relay?: Relay;
  }) {}

  /** Acknowledgements stay queued until the controller removes the lease.
   * Split large answers over polls without starving heartbeats. */
  reports(): Report[] {
    const reports: Report[] = [];
    let bytes = 0;
    for (const { report } of this.active.values()) {
      if (!report) continue;
      const size = Buffer.byteLength(JSON.stringify(report)) + 1;
      if (size + bytes > 96 * 1024) continue;
      bytes += size;
      reports.push(report);
    }
    return reports;
  }

  private release(slot: Slot) {
    this.active.delete(slot.lease.leaseId);
    clearTimeout(slot.deadline);
    slot.stop.abort();
    const work = slot.finished;
    if (work) {
      this.stopping.add(work);
      void work.finally(() => this.stopping.delete(work));
    }
  }

  async close() {
    for (const slot of this.active.values()) this.release(slot);
    await Promise.all(this.stopping);
  }

  /** A voluntary departure lets an in-flight request and final checkpoint
   * finish before leave fences the worker. Revocation and TTL still win. */
  async drain() {
    const drains = [...this.active.values()].filter(slot => slot.drain)
      .map(slot => Promise.race([slot.drain!(), slot.finished!]));
    if (drains.length) await Promise.race([Promise.all(drains), delay(8000, undefined, { ref: false })]);
  }

  accept(value: unknown, started: number, models: Map<string, Provider>): PollResponse {
    const parsed = poll.safeParse(value);
    const invalid = () => new UserError("The dashboard returned an invalid assignment. Stopping this worker.");
    if (!parsed.success) throw invalid();
    const { fingerprint, status, leases } = parsed.data;
    if (fingerprint !== this.options.fingerprint || leases.length > this.options.slots ||
        new Set(leases.map(l => l.leaseId)).size !== leases.length ||
        new Set(leases.map(l => l.jobId)).size !== leases.length ||
        (leases.length && status !== "online" && status !== "draining")) throw invalid();

    for (const slot of this.active.values()) {
      const lease = leases.find(l => l.leaseId === slot.lease.leaseId);
      if (!lease) this.release(slot);
      else if (lease.jobId !== slot.lease.jobId || JSON.stringify(lease.task) !== JSON.stringify(slot.lease.task)) throw invalid();
    }
    for (const lease of leases) {
      const prior = this.active.get(lease.leaseId);
      const remaining = lease.ttlMs - (Date.now() - started);
      if (remaining <= 0 || remaining > lease.ttlMs) {
        if (prior) this.release(prior);
        continue;
      }
      if (!prior && (status !== "online" || this.active.size + this.stopping.size >= this.options.slots)) continue;
      const slot: Slot = prior ?? { lease, stop: new AbortController() };
      clearTimeout(slot.deadline);
      // This timer is independent of network errors, model discovery and
      // long pulls. Only a fresh authenticated poll can extend it.
      slot.deadline = setTimeout(() => this.release(slot), remaining);
      this.active.set(lease.leaseId, slot);
      slot.finished ??= this.start(slot, models);
    }
    return parsed.data;
  }

  private async start(slot: Slot, models: Map<string, Provider>) {
    const { jobId, leaseId, task } = slot.lease;
    const fence = { jobId, leaseId };
    const { engine, directApps, lanIp, relay } = this.options;
    const signal = slot.stop.signal;
    try {
      if (task.kind === "app" && engine) {
        // Only local flags can authorize a listener. In particular, an older
        // controller omitting portable cannot change this process's mode.
        if (task.portable && relay && !directApps && !lanIp) {
          await hostPortable(engine, task, signal, fence, relay, drain => { slot.drain = drain; });
          return;
        }
        if (!task.portable && directApps && !relay) {
          await hostApp(engine, task, lanIp ?? "127.0.0.1", signal, port => {
            slot.report = { ...fence, status: "ready", port, lan: !!lanIp };
          });
        }
      } else if (task.kind === "ai") {
        const source = models.get(task.model);
        if (source) {
          const result = await inferLocal(source, task, signal);
          slot.report = { ...fence, status: "done", result };
          return;
        }
      }
    } catch { /* No runtime error or upstream body belongs in the report. */ }
    slot.report = { ...fence, status: "failed" };
  }
}
