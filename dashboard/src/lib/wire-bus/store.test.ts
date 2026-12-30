import { createHmac } from "node:crypto";
import {
  fsyncSync, linkSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComputeRouter } from "../compute-router";
import { WireBusStore, type WireStoreOptions } from "./index";
import { projectPath } from "./journal";

vi.mock("server-only", () => ({}));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, fsyncSync: vi.fn(fs.fsyncSync), readlinkSync: vi.fn(fs.readlinkSync) };
});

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
  it.skipIf(process.platform === "win32")("pins only the two standard macOS aliases and leaves nested paths for validation", () => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
    try {
      for (const alias of ["/var", "/tmp"]) {
        const directory = alias + "/folders/untrusted-link/subdir";
        const canonical = projectPath("/private" + directory, project);
        for (const target of ["private" + alias, "/private" + alias]) {
          vi.mocked(readlinkSync).mockReturnValueOnce(target);
          expect(projectPath(directory, project)).toBe(canonical);
          expect(readlinkSync).toHaveBeenLastCalledWith(alias);
        }
        vi.mocked(readlinkSync).mockReturnValueOnce("/untrusted");
        expect(projectPath(directory, project)).toBe(join(directory, basename(canonical)));
      }
      vi.mocked(readlinkSync).mockClear();
      for (const directory of ["/tmp-other", "/variable", "/user/tmp", "/private/var"]) {
        expect(projectPath(directory, project)).toMatch(directory + "/");
      }
      expect(readlinkSync).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([
    { version: 2 }, { schema: "@1" }, { schema: "document@-3" }, { schema: "document" }, { schema: "a@1@2" }, { schema: "x@123456789" },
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
    let payload: unknown = Array(2000).fill("x");
    for (let i = 0; i < 7; i++) payload = { documents: payload };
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

describe("producer and adapter boundaries", () => {
  it.each(["private", "restricted-pii"])("checks the %s reservation before dispatch and cold replay", dataClass => {
    router.registerWorker({
      id: "provider", kind: "cloud-openai", locality: "cloud", name: "Cloud", endpoint: "https://provider.invalid",
      models: [], status: "online", supportsDataClasses: ["public", "private", "restricted-pii"],
      heartbeatTtlMs: 5000, lastHeartbeatAt: new Date(now).toISOString(), maxSlots: 1, activeSlots: 0,
      costPer1kTokensMicroUsd: 1,
    });
    // Simulate a faulty provider fallback returning a real lease for the wrong class.
    const reserve = router.routeEnvelope.bind(router);
    vi.spyOn(router, "routeEnvelope").mockImplementationOnce((envelope, request) =>
      reserve({ ...envelope, dataClass: "public" }, request));
    const failed = store.ingestEnvelope({ ...input({ dataClass }), preferredWorkerKind: "cloud-openai" });
    expect(failed.deadLetter?.status).toBe("pending");
    expect(compute).not.toHaveBeenCalled();
    expect(router.getStatus().budget).toMatchObject({ spentMicroUsd: 0, reservedMicroUsd: 0 });
    const retried = new WireBusStore(options).replayDeadLetter(project, original.id);
    expect(retried.committed).toBe(true);
    expect(compute).toHaveBeenCalledExactlyOnceWith(
      { id: "mini", kind: "local-ollama", locality: "local" },
      expect.objectContaining({ dataClass }),
      { estimatedCostMicroUsd: 10, preferredWorkerKind: "local-ollama" },
    );
  });

  it("reads only own data properties and refuses ambiguous or sensitive identities", () => {
    const getter = vi.fn(() => "public");
    const inherited = Object.assign(Object.create({ dataClass: "public" }), original);
    delete inherited.dataClass;
    for (const envelope of [
      inherited, Object.defineProperty({ ...original }, "dataClass", { get: getter }),
      { ...original, provenance: { ...original.provenance, parentEnvelopeIds: Array(1) } },
      { ...original, idempotencyKey: String.fromCharCode(0xd800) },
      ...["__proto__", "prototype", "constructor", "Bearer.raw", "12-----3456789", "192.0.2.1",
        "id:glpat-raw", "123:45:6789", "4111:::::1111:::::1111:::::1111"].map(id => ({ ...original, id })),
    ]) expect(() => store.ingestEnvelope({ ...input(), envelope })).toThrow("INVALID_ENVELOPE");
    expect(getter).not.toHaveBeenCalled();
    expect(() => new WireBusStore({ ...options, secret: "  " })).toThrow("INVALID_ENVELOPE");
    expect(() => store.ingestEnvelope({ ...input(), environmentIds: "env-dev" as never })).toThrow("FORBIDDEN");
    expect(readdirSync(baseDir)).toEqual([]);
  });

  it("keeps sensitive trace digits, dynamic keys and errors out of packets, disk, and replay", () => {
    const traceId = "aaaaaaaa4111111111111111bbbbbbbb", spanId = "aaaa123456789aaa";
    const packets: string[] = [];
    const protectedStore = new WireBusStore({ ...options, compute(worker, envelope) {
      packets.push(JSON.stringify({ worker, envelope }));
      if (packets.length === 1) throw new Error("Bearer raw");
      return 1;
    } });
    const first = protectedStore.ingestEnvelope(input({
      dataClass: "private", spanId, traceId, payload: { rows: [{ JaneDoe: 1 }, { "Bearer.raw": true }] },
    }));
    const replay = protectedStore.replayDeadLetter(project, original.id);
    expect(replay.committed).toBe(true);
    expect(replay.trace.envelope.traceId).toBe(first.trace.envelope.traceId);
    expect(replay.trace.envelope.provenance.replayOfSpanId).toBe(first.trace.envelope.spanId);
    const cold = new WireBusStore(options).tracePage(project);
    expect(JSON.stringify([first, replay, cold, packets, readFileSync(files()[0], "utf8")]))
      .not.toMatch(/4111111111111111|123456789|JaneDoe|Bearer/);
  });

  it.each([-0, -1, 0.25, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("rejects bad estimates and settlements (%s)", cost => {
    expect(() => store.ingestEnvelope({ ...input(), estimatedCostMicroUsd: cost })).toThrow("INVALID_ENVELOPE");
    expect(readdirSync(baseDir)).toEqual([]);
    compute.mockReturnValueOnce(cost);
    expect(store.ingestEnvelope(input())).toMatchObject({ committed: false, deadLetter: { code: "WORKER_LOST" } });
    expect(router.getStatus().budget).toMatchObject({ reservedMicroUsd: 0, spentMicroUsd: 0 });
  });

  it("contains a rejected async adapter without publishing an effect or logging the rejection", async () => {
    compute.mockImplementationOnce((async () => { throw new Error("Bearer raw"); }) as never);
    const failed = store.ingestEnvelope(input());
    await Promise.resolve();
    expect(failed.deadLetter?.code).toBe("WORKER_LOST");
    expect(readFileSync(files()[0], "utf8")).not.toContain("Bearer raw");
    expect(router.getStatus().budget).toMatchObject({ reservedMicroUsd: 0, spentMicroUsd: 0 });
  });
});

describe("exclusive publication", () => {
  it("pins classification, schema, content and scope across wires, cold starts and compaction", () => {
    const small = new WireBusStore({ ...options, maxTraces: 1 });
    router.heartbeat("mini", "offline");
    small.ingestEnvelope(input());
    function checkFanOut() {
      for (const fields of [
        { dataClass: "public" }, { schema: "document@2" }, { payload: { status: "paid" } },
        { scope: { ...original.scope, environmentId: "other" } },
      ]) {
        const fork = { ...input({ ...fields, id: "alias" }), wireId: "mirror", targetNodeId: "cloud" };
        expect(() => new WireBusStore(options).ingestEnvelope(fork)).toThrow("DELIVERY_CONFLICT");
      }
    }
    checkFanOut();
    router.heartbeat("mini");
    small.replayDeadLetter(project, original.id);
    small.ingestEnvelope(second());
    checkFanOut();
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("serializes reentrant ingress, replay and manual transitions even through another store", () => {
    const other = new WireBusStore(options);
    const blocked: string[] = [];
    const compete = () => {
      for (const attempt of [
        () => other.ingestEnvelope(input()), () => store.replayDeadLetter(project, "doc-2"),
        () => other.recordHop(project, original.id, { status: "succeeded" }),
        () => store.deadLetterEnvelope(project, original.id),
      ]) {
        try { attempt(); } catch (error) { blocked.push((error as Error).message); }
      }
      return 8;
    };
    compute.mockImplementationOnce(compete);
    expect(store.ingestEnvelope(input()).committed).toBe(true);
    router.heartbeat("mini", "offline");
    other.ingestEnvelope(second());
    router.heartbeat("mini");
    compute.mockImplementationOnce(compete);
    expect(store.replayDeadLetter(project, "doc-2").committed).toBe(true);
    expect(other.replayDeadLetter(project, "doc-2").duplicate).toBe(true);
    expect(blocked).toEqual(Array(8).fill("WIRE_STORAGE_BUSY"));
    expect(router.getStatus().budget.spentMicroUsd).toBe(16);
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("fails closed on a busy lock, ignores a partial temp and rejects damaged published receipts", () => {
    const dir = projectPath(baseDir, project);
    const lock = dir + ".lock";
    writeFileSync(lock, "other writer");
    expect(() => store.ingestEnvelope(input())).toThrow("WIRE_STORAGE_BUSY");
    expect(readFileSync(lock, "utf8")).toBe("other writer");
    expect(compute).not.toHaveBeenCalled();
    rmSync(lock);
    store.ingestEnvelope(input());
    const [file] = files();
    const bytes = readFileSync(file, "utf8");
    writeFileSync(file + ".interrupted.tmp", bytes.slice(0, 80));
    expect(new WireBusStore(options).ingestEnvelope(input()).duplicate).toBe(true);
    for (const damaged of [bytes.slice(0, 80), bytes.replace(/"mac":"(\w+)"/, '"mac":"$1zz"'), bytes + " ".repeat(131072)]) {
      writeFileSync(file, damaged);
      expect(() => new WireBusStore(options).ingestEnvelope(input())).toThrow("WIRE_STORAGE_UNAVAILABLE");
    }
    writeFileSync(file, bytes);
    expect(new WireBusStore(options).ingestEnvelope(input()).duplicate).toBe(true);
    expect(compute).toHaveBeenCalledOnce();
  });

  it("never acknowledges or replays a cached receipt truncated in place", () => {
    store.ingestEnvelope(input());
    const [file] = files();
    const bytes = readFileSync(file, "utf8");
    writeFileSync(file, bytes.slice(0, 32));
    expect(() => store.ingestEnvelope(input())).toThrow("WIRE_STORAGE_UNAVAILABLE");
    writeFileSync(file, bytes);
    store.deadLetterEnvelope(project, original.id);
    writeFileSync(file, "");
    expect(() => store.replayDeadLetter(project, original.id)).toThrow("WIRE_STORAGE_UNAVAILABLE");
    expect(compute).toHaveBeenCalledOnce();
    expect(readFileSync(file, "utf8")).toBe("");
  });

  it("recovers bindings from signed older traces and refuses unsafe legacy projections", () => {
    store.ingestEnvelope(input());
    const [file] = files();
    const { receipt } = JSON.parse(readFileSync(file, "utf8"));
    delete receipt.operation;
    delete receipt.binding;
    receipt.delivery.trace.envelope.redaction.policyRevision = "wire-v1";
    function writeLegacy() {
      const mac = createHmac("sha256", options.secret!)
        .update("switchyard/wire-receipt/v1\0").update(basename(projectPath(baseDir, project)))
        .update(JSON.stringify(receipt)).digest("hex");
      writeFileSync(file, JSON.stringify({ receipt, mac }));
    }
    writeLegacy();
    const cold = new WireBusStore(options);
    expect(cold.ingestEnvelope(input()).duplicate).toBe(true);
    expect(() => cold.ingestEnvelope({ ...input({ id: "alias", dataClass: "public" }), wireId: "alias" }))
      .toThrow("DELIVERY_CONFLICT");
    receipt.delivery.trace.envelope.redaction.masked.push("/JaneDoe");
    writeLegacy();
    expect(() => new WireBusStore(options).tracePage(project)).toThrow("WIRE_STORAGE_UNAVAILABLE");
  });

  it("refuses symlink ancestors and symlinked or hard-linked receipts", () => {
    const outside = mkdtempSync(join(baseDir, "outside-"));
    symlinkSync(outside, join(baseDir, "alias"));
    const redirected = new WireBusStore({ ...options, baseDir: join(baseDir, "alias", "nested") });
    expect(() => redirected.ingestEnvelope(input())).toThrow("WIRE_STORAGE_UNAVAILABLE");
    expect(readdirSync(outside)).toEqual([]);
    store.ingestEnvelope(input());
    const [file] = files();
    const moved = join(outside, "receipt");
    renameSync(file, moved);
    for (const link of [symlinkSync, linkSync]) {
      link(moved, file);
      expect(() => new WireBusStore(options).listTraces(project)).toThrow("WIRE_STORAGE_UNAVAILABLE");
      rmSync(file);
    }
  });

  it("does not publish or charge on a failed temporary file flush", () => {
    vi.mocked(fsyncSync).mockImplementationOnce(() => { throw new Error("disk error: sensitive path"); });
    expect(() => store.ingestEnvelope(input())).toThrow("WIRE_STORAGE_UNAVAILABLE");
    expect(files()).toEqual([]);
    expect(router.getStatus().budget).toMatchObject({ spentMicroUsd: 0, reservedMicroUsd: 0 });
    expect(store.ingestEnvelope(input()).committed).toBe(true);
  });

  it.runIf(process.platform === "linux")("preserves one charge when the directory flush fails after rename", async () => {
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(fsyncSync).mockImplementationOnce(fs.fsyncSync)
      .mockImplementationOnce(() => { throw new Error("directory flush failed"); });
    expect(() => store.ingestEnvelope(input())).toThrow("WIRE_STORAGE_UNAVAILABLE");
    expect(new WireBusStore(options).ingestEnvelope(input())).toMatchObject({ duplicate: true, committed: false });
    expect(router.getStatus().budget).toMatchObject({ spentMicroUsd: 8, reservedMicroUsd: 0 });
    expect(compute).toHaveBeenCalledOnce();
  });

  it("refuses a project swap during computation and releases the hold without charging", () => {
    const dir = projectPath(baseDir, project);
    const outside = mkdtempSync(join(baseDir, "outside-"));
    compute.mockImplementationOnce(() => {
      renameSync(dir, dir + ".saved");
      symlinkSync(outside, dir);
      return 8;
    });
    expect(() => store.ingestEnvelope(input())).toThrow("WIRE_STORAGE_UNAVAILABLE");
    expect(readdirSync(outside)).toEqual([]);
    expect(router.getStatus().budget).toMatchObject({ reservedMicroUsd: 0, spentMicroUsd: 0 });
    rmSync(dir);
    renameSync(dir + ".saved", dir);
    expect(store.ingestEnvelope(input()).committed).toBe(true);
    expect(router.getStatus().budget.spentMicroUsd).toBe(8);
  });
});
