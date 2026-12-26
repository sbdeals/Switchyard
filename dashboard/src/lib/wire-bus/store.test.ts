import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComputeRouter } from "../compute-router";
import { WireBusStore, type WireStoreOptions } from "./index";
import { projectPath } from "./journal";

vi.mock("server-only", () => ({}));

const project = "p1";
const start = Date.parse("2026-12-25T14:00:00Z");
let now: number;
let baseDir: string;
let store: WireBusStore;
let router: ComputeRouter;
let options: WireStoreOptions;
const compute = vi.fn(() => 8);
const original = {
  version: 1, schema: "document@1", id: "doc-1", graphRevision: "rev-1",
  occurredAt: new Date(start).toISOString(), traceId: "a".repeat(32), spanId: "b".repeat(16),
  scope: { tenantId: "t", projectId: project, environmentId: "env" },
  dataClass: "restricted-pii", idempotencyKey: "user@example.test",
  provenance: { trust: "data-only", sourceNodeId: "adapter", sourceEventId: "receipt:1", parentEnvelopeIds: [] },
  payload: { password: "canary", memo: "123-45-6789", status: "received" },
};
function input(fields: Record<string, unknown> = {}) {
  return { wireId: "mail", targetNodeId: "extract", estimatedCostMicroUsd: 10, envelope: { ...original, ...fields } };
}
function second() { return input({ id: "doc-2", idempotencyKey: "mail-2" }); }
function files() {
  const dir = projectPath(baseDir, project);
  return readdirSync(dir).map(file => join(dir, file));
}

beforeEach(() => {
  now = start;
  baseDir = mkdtempSync(join(tmpdir(), "wire-store-"));
  router = new ComputeRouter({ budgetMicroUsd: 100, now: () => now, workers: [{
    id: "mini", kind: "local-ollama", locality: "local", name: "Mac", endpoint: "http://localhost",
    models: ["tax"], status: "online", supportsDataClasses: ["restricted-pii", "private", "public"],
    heartbeatTtlMs: 5000, lastHeartbeatAt: new Date(now).toISOString(), maxSlots: 1, activeSlots: 0,
    costPer1kTokensMicroUsd: 1,
  }] });
  compute.mockClear();
  options = { baseDir, router, now: () => now, secret: "server-side-test", compute };
  store = new WireBusStore(options);
});

afterEach(() => rmSync(baseDir, { force: true, recursive: true }));

describe("wire input boundary", () => {
  it.each([
    { version: 2 }, { schema: "@1" }, { schema: "document@-3" }, { schema: "document" }, { schema: "a@1@2" },
    { traceId: "0".repeat(32) }, { traceId: "A".repeat(32) }, { spanId: "0".repeat(16) }, { spanId: "abc" },
    { spanId: "4111111111111111" }, { parentSpanId: "x".repeat(16) }, { dataClass: "unknown" },
    { occurredAt: "2026-02-30T12:00:00Z" }, { occurredAt: "2026-06-09" }, { occurredAt: "2026-01-01T01:00:00+01:00" },
    { idempotencyKey: "" }, { provenance: { ...original.provenance, trust: "command" } },
    { provenance: { ...original.provenance, replayOfSpanId: "a".repeat(16) } },
    { id: "sk-test-canary" }, { graphRevision: "123_45_6789" }, { id: "name@example.test" },
    { scope: { ...original.scope, projectId: "../../traversal" } },
  ])("rejects invalid or sensitive metadata %j before dispatch", fields => {
    expect(() => store.ingestEnvelope(input(fields))).toThrow("INVALID_ENVELOPE");
    expect(compute).not.toHaveBeenCalled();
    expect(readdirSync(baseDir)).toEqual([]);
  });

  it("does not follow project symlinks or traversal strings", () => {
    for (const id of ["", "..", ".", "../p", "p/../r", "..\\r", "%2F", "/tmp", "a\0b"]) {
      expect(() => store.listTraces(id)).toThrow("INVALID_ENVELOPE");
    }
    symlinkSync(baseDir, projectPath(baseDir, project));
    expect(() => store.ingestEnvelope(input())).toThrow("WIRE_STORAGE_UNAVAILABLE");
  });

  it("does not route or charge an oversized projection even if the raw input is small", () => {
    const payload = { ["a".repeat(60)]: Array(2000).fill("x") };
    expect(() => store.ingestEnvelope(input({ payload }))).toThrow("TRACE_TOO_LARGE");
    expect(compute).not.toHaveBeenCalled();
    expect(router.getStatus().budget.spentMicroUsd).toBe(0);
  });
});

describe("receipt durability", () => {
  it("persists only authenticated projections and replaces the entire receipt atomically", () => {
    const created = store.ingestEnvelope(input({
      redaction: { omitted: ["canary"] }, extra: "canary", contentId: "canary", keyVersion: "canary",
      provenance: { ...original.provenance, bearer: "canary" },
    }));
    expect(created.trace.hops.map(h => h.status)).toEqual(["queued", "running", "succeeded"]);
    const [file] = files();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(projectPath(baseDir, project)).mode & 0o777).toBe(0o700);
    const old = statSync(file).ino;
    Object.assign(created.trace.envelope, { dataClass: "public" });
    expect(store.listTraces(project)[0].envelope.dataClass).toBe("restricted-pii");
    store.deadLetterEnvelope(project, original.id, { code: "canary", errorMessage: "Bearer canary" });
    expect(files()).toEqual([file]);
    expect(statSync(file).ino).not.toBe(old);
    const raw = readFileSync(file, "utf8");
    expect(raw).not.toMatch(/canary|123-45-6789|example\.test|server-side-test|localhost/);
    expect(new WireBusStore(options).listDeadLetters(project)[0].code).toBe("DELIVERY_FAILED");
    writeFileSync(file, raw.replace("received", "canary"));
    expect(() => new WireBusStore(options).listTraces(project)).toThrow("WIRE_STORAGE_UNAVAILABLE");
  });

  it("deduplicates across store instances and rejects conflicting content or reused IDs", () => {
    const other = new WireBusStore(options);
    expect(other.listTraces(project)).toEqual([]);
    const first = store.ingestEnvelope(input());
    const duplicate = other.ingestEnvelope(input({ id: "retry" }));
    expect(duplicate).toMatchObject({ duplicate: true, committed: false, skipped: true });
    expect(duplicate.trace.envelope.id).toBe(first.trace.envelope.id);
    expect(() => store.ingestEnvelope(input({ payload: { ...original.payload, password: "different" } }))).toThrow("DELIVERY_CONFLICT");
    expect(() => store.ingestEnvelope(input({ idempotencyKey: "second" }))).toThrow("DELIVERY_CONFLICT");
    expect(router.getStatus().budget).toMatchObject({ spentMicroUsd: 8, reservedMicroUsd: 0 });
    expect(compute).toHaveBeenCalledOnce();
  });

  it("commits once per target across wires and skips an acknowledged write on replay", () => {
    store.ingestEnvelope(input());
    const alias = { ...input({ id: "doc-2" }), wireId: "mirror" };
    expect(store.ingestEnvelope(alias)).toMatchObject({ duplicate: false, committed: false, skipped: true });
    const branch = { ...input({ id: "doc-3" }), wireId: "fork", targetNodeId: "archive" };
    expect(store.ingestEnvelope(branch).committed).toBe(true);
    store.deadLetterEnvelope(project, original.id, { code: "WORKER_LOST" });
    const restarted = new WireBusStore(options);
    const replayed = restarted.replayDeadLetter(project, original.id);
    expect(replayed).toMatchObject({ skipped: true, committed: false, deadLetter: { status: "resolved" } });
    expect(replayed.trace.hops.at(-1)?.effect).toBe("skipped");
    expect(compute).toHaveBeenCalledTimes(2);
    expect(router.getStatus().budget.spentMicroUsd).toBe(16);
  });

  it("bounds retention while keeping receipts and protects pending work", () => {
    const small = new WireBusStore({ ...options, maxTraces: 1 });
    router.heartbeat("mini", "offline");
    small.ingestEnvelope(input());
    expect(() => small.ingestEnvelope(second())).toThrow("WIRE_STORAGE_FULL");
    router.heartbeat("mini");
    small.replayDeadLetter(project, original.id);
    small.ingestEnvelope(second());
    const restarted = new WireBusStore({ ...options, maxTraces: 1 });
    expect(restarted.listTraces(project).map(t => t.envelope.id)).toEqual(["doc-2"]);
    expect(() => restarted.ingestEnvelope(input())).toThrow("RECEIPT_RETAINED");
    expect(restarted.ingestEnvelope({ ...input({ id: "third" }), wireId: "mirror" }).skipped).toBe(true);
    expect(compute).toHaveBeenCalledTimes(2);
  });
});

describe("failure, replay and queries", () => {
  it("chains attempts under the original identity while re-evaluating locality and holding to expiry", () => {
    router.heartbeat("mini", "offline");
    const first = store.ingestEnvelope({ ...input(), preferredWorkerKind: "cloud-anthropic" });
    expect(first.deadLetter).toMatchObject({ status: "pending", code: "LOCAL_COMPUTE_UNAVAILABLE", attempt: 1 });
    now += 1000;
    const retry = store.replayDeadLetter(project, original.id);
    expect(retry.deadLetter).toMatchObject({ status: "pending", attempt: 2, replayedCount: 1 });
    expect(retry.trace.envelope.deadLetter?.expiresAt).toBe(first.trace.envelope.deadLetter?.expiresAt);
    expect(retry.trace.envelope.provenance.replayOfSpanId).toBe(original.spanId);
    expect(retry.trace.envelope.spanId).toMatch(/^[a-f0-9]{16}$/);
    expect(retry.trace.envelope.spanId).not.toBe(original.spanId);
    router.heartbeat("mini");
    const success = store.replayDeadLetter(project, original.id);
    expect(success.trace.envelope.provenance.replayOfSpanId).toBe(retry.trace.envelope.spanId);
    expect(success.trace.envelope.deadLetter).toBeUndefined();
    expect(success.trace.hops.slice(0, first.trace.hops.length)).toEqual(first.trace.hops);
    expect(success.trace.hops.at(-1)).toMatchObject({ attempt: 3, locality: "local", status: "succeeded" });
    expect(success.trace.envelope.contentId).toBe(first.trace.envelope.contentId);
    expect(success.trace.envelope.idempotencyKey).toBe(first.trace.envelope.idempotencyKey);
    expect(success.deadLetter).toMatchObject({ status: "replayed", replayedCount: 2 });
    expect(store.replayDeadLetter(project, original.id).duplicate).toBe(true);
    expect(compute).toHaveBeenCalledOnce();
  });

  it("rejects expired replays and compacts expired work under pressure", () => {
    const small = new WireBusStore({ ...options, maxTraces: 1 });
    router.heartbeat("mini", "offline");
    small.ingestEnvelope(input());
    now += 31 * 86400_000;
    expect(() => small.replayDeadLetter(project, original.id)).toThrow("REPLAY_EXPIRED");
    expect(small.ingestEnvelope(second()).duplicate).toBe(false);
    expect(() => small.ingestEnvelope(input())).toThrow("RECEIPT_RETAINED");
  });

  it("never retries through manual status changes or repeats a downstream success", () => {
    store.ingestEnvelope({ ...input(), defer: true });
    store.recordHop(project, original.id, { status: "running" });
    store.recordHop(project, original.id, { status: "failed", code: "STALLED" });
    expect(() => store.recordHop(project, original.id, { status: "succeeded" })).toThrow("DELIVERY_CONFLICT");
    expect(store.recordHop(project, original.id, { status: "dead_lettered" }).deadLetter?.code).toBe("STALLED");
    expect(store.recordHop(project, original.id, { status: "replayed" }).committed).toBe(true);
    expect(store.recordHop(project, original.id, { status: "succeeded" }).duplicate).toBe(true);
    expect(compute).toHaveBeenCalledOnce();
  });

  it("records each explicit transition once and applies privacy to deferred success", () => {
    store.ingestEnvelope({ ...input(), defer: true });
    store.recordHop(project, original.id, { status: "running" });
    const delivered = store.recordHop(project, original.id, { status: "succeeded" });
    expect(delivered.trace.hops.map(h => h.status)).toEqual(["queued", "running", "succeeded"]);
    router.heartbeat("mini", "offline");
    store.ingestEnvelope({ ...second(), defer: true });
    const denied = store.recordHop(project, "doc-2", { status: "succeeded" });
    expect(denied.deadLetter?.code).toBe("LOCAL_COMPUTE_UNAVAILABLE");
    expect(compute).toHaveBeenCalledOnce();
  });

  it("refuses replay before charging for an attempt that cannot fit in the trace", () => {
    router.heartbeat("mini", "offline");
    store.ingestEnvelope(input());
    for (let i = 0; i < 84; i++) store.replayDeadLetter(project, original.id);
    expect(store.listTraces(project)[0].hops).toHaveLength(255);
    router.heartbeat("mini");
    expect(() => store.replayDeadLetter(project, original.id)).toThrow("HOP_LIMIT_REACHED");
    expect(compute).not.toHaveBeenCalled();
    expect(router.getStatus().budget.remainingMicroUsd).toBe(100);
    expect(new WireBusStore(options).listDeadLetters(project)[0].status).toBe("pending");
  });

  it("releases an over-budget settlement without recording a successful effect", () => {
    compute.mockReturnValueOnce(101);
    expect(store.ingestEnvelope(input())).toMatchObject({
      committed: false, deadLetter: { code: "BUDGET_EXCEEDED", status: "pending" },
    });
    expect(router.getStatus().budget).toMatchObject({ remainingMicroUsd: 100, reservedMicroUsd: 0 });
    expect(store.replayDeadLetter(project, original.id).committed).toBe(true);
  });

  it("releases the reservation and returns only a fixed diagnostic after compute throws", () => {
    compute.mockImplementationOnce(() => { throw new Error("Bearer raw-secret"); });
    const delivery = store.ingestEnvelope(input());
    expect(delivery.deadLetter?.code).toBe("WORKER_LOST");
    expect(JSON.stringify(delivery)).not.toContain("raw-secret");
    expect(router.getStatus().budget).toMatchObject({ remainingMicroUsd: 100, reservedMicroUsd: 0 });
    expect(store.replayDeadLetter(project, original.id).committed).toBe(true);
  });

  it("filters by authorized scope and status and prioritizes pending letters before limiting", () => {
    store.ingestEnvelope({ ...input(), estimatedCostMicroUsd: 101 });
    now++;
    store.ingestEnvelope({ ...second(), wireId: "upload" });
    store.deadLetterEnvelope(project, "doc-2");
    store.replayDeadLetter(project, "doc-2");
    expect(store.listDeadLetters(project, { limit: 1 })[0]).toMatchObject({ status: "pending", code: "BUDGET_EXCEEDED" });
    expect(store.listTraces(project, { wireId: "mail", status: "dead_lettered" })).toHaveLength(1);
    expect(store.listTraces(project, { dataClass: "public" })).toEqual([]);
    expect(store.listTraces("other")).toEqual([]);
    expect(store.summary(project, { limit: 1 })).toEqual({ pending: 1, succeeded: 1, total: 2 });
    expect(store.listDeadLetters(project, { tenantId: "other" })).toEqual([]);
    expect(() => store.replayDeadLetter(project, "doc-1", { environmentIds: [] })).toThrow("FORBIDDEN");
  });
});
