import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ComputeRouter, getComputeRouter, isWorkerKind, resetComputeRouter,
  type ComputeWorker, type WorkerRef,
} from "./index";

vi.mock("server-only", () => ({}));

const start = Date.parse("2026-12-25T14:00:00Z");
const privateEnvelope = { id: "document-1", dataClass: "restricted-pii" } as const;
const publicEnvelope = { id: "usage-2", dataClass: "public" } as const;
const mini = { id: "mini", kind: "local-ollama", locality: "local" } as const;
const gpu = { id: "gpu", kind: "local-vllm", locality: "local" } as const;
const mesh = { id: "mesh", kind: "tailscale-cluster", locality: "local" } as const;
const openai = { id: "provider-a", kind: "cloud-openai", locality: "cloud" } as const;
const anthropic = { id: "provider-b", kind: "cloud-anthropic", locality: "cloud" } as const;

function worker(ref: WorkerRef): ComputeWorker {
  return {
    ...ref, name: "private-name", models: ["private-model"], endpoint: "http://private-endpoint.invalid",
    maxSlots: 1, activeSlots: 0, status: "online", lastHeartbeatAt: new Date(start).toISOString(),
    heartbeatTtlMs: 15_000, costPer1kTokensMicroUsd: 5,
    // Even a provider advertising support for everything must be filtered.
    supportsDataClasses: ["public", "internal", "private", "restricted-pii"],
  };
}

function routerWith(...workers: ComputeWorker[]) {
  return new ComputeRouter({ budgetMicroUsd: 100, workers, now: () => start });
}

afterEach(() => {
  resetComputeRouter();
  vi.unstubAllEnvs();
});

describe("hard privacy policy", () => {
  it.each(["restricted-pii", "private"] as const)("enforces local-only %s on each route and reservation", dataClass => {
    const router = routerWith(worker(openai), worker(anthropic), worker(mini), worker(gpu), worker(mesh));
    const envelope = { id: "test", dataClass };
    const request = { preferredWorkerKind: openai.kind, estimatedCostMicroUsd: 1, dataClass: "public" };
    for (const local of [mini, gpu, mesh]) {
      expect(router.previewRoute({ ...request, dataClass })).toEqual({ allowed: true, worker: local });
      expect(router.routeEnvelope(envelope, request)).toMatchObject({ allowed: true, worker: local });
    }
    // Local capacity is exhausted. Explicit targeting, cheaper cloud, overflow
    // and a forged request class must all leave cloud slots untouched.
    for (const cloud of [openai, anthropic]) {
      const retry = { ...request, preferredWorkerKind: cloud.kind, estimatedCostMicroUsd: 0 };
      const denial = router.previewRoute({ ...retry, dataClass });
      expect(denial).toMatchObject({ allowed: false, code: "LOCAL_COMPUTE_UNAVAILABLE", deadLetterRecommended: true });
      expect(router.routeEnvelope(envelope, retry)).toEqual(denial);
      expect(() => router.reserveSlot(cloud.id, envelope, 0)).toThrow("LOCAL_COMPUTE_UNAVAILABLE");
      expect(router.getStatus().workers.find(w => w.id === cloud.id)).toMatchObject({ activeSlots: 0, fencingToken: 0 });
      expect(router.previewRoute({ ...retry, dataClass: "public" })).toEqual({ allowed: true, worker: cloud });
    }
  });

  it("excludes unhealthy, incompatible and full local workers even ahead of a budget denial", () => {
    const router = routerWith(
      { ...worker(mini), status: "degraded" },
      { ...worker(gpu), supportsDataClasses: ["public"] },
      { ...worker(mesh), activeSlots: 1 }, worker(openai),
    );
    const input = { ...privateEnvelope, estimatedCostMicroUsd: 101 };
    expect(router.previewRoute(input)).toMatchObject({ code: "LOCAL_COMPUTE_UNAVAILABLE" });
    router.heartbeat(mesh.id, "online", 0);
    expect(router.previewRoute(input)).toMatchObject({ code: "BUDGET_EXCEEDED" });
    router.heartbeat(mesh.id, "offline");
    expect(router.previewRoute(input)).toMatchObject({ code: "LOCAL_COMPUTE_UNAVAILABLE" });
  });

  it("rejects invalid enrollment and unknown data classes instead of treating them as exportable", () => {
    const router = routerWith(worker(openai));
    expect(() => router.registerWorker({ ...worker(openai), locality: "local" } as ComputeWorker)).toThrow();
    expect(() => router.registerWorker({ ...worker(mini), id: "sk-fakeCanary123" })).toThrow();
    expect(() => router.registerWorker({ ...worker(mini), maxSlots: 1.5 })).toThrow();
    expect(() => router.registerWorker({ ...worker(mini), lastHeartbeatAt: "bad" })).toThrow();
    expect(() => router.registerWorker({ ...worker(mini), heartbeatTtlMs: 0 })).toThrow();
    expect(isWorkerKind("__proto__")).toBe(false);
    expect(isWorkerKind("constructor")).toBe(false);
    expect(() => router.previewRoute({ dataClass: "unknown" as "public", estimatedCostMicroUsd: 0 })).toThrow();
    expect(() => router.reserveSlot(openai.id, { id: "test", dataClass: undefined as never }, 1)).toThrow();
  });

  it("isolates registration, status and dry runs from each other and omits operator-only fields", () => {
    const record = worker(mini);
    const router = routerWith(record);
    const before = router.getStatus();
    Object.assign(record, { locality: "cloud", status: "offline" });
    Object.assign(router.getStatus().workers[0], { activeSlots: 1 });
    const preview = router.previewRoute({ ...privateEnvelope, estimatedCostMicroUsd: 50 });
    expect(preview).toEqual({ allowed: true, worker: mini });
    expect(router.getStatus()).toEqual(before);
    expect(JSON.stringify(before)).not.toMatch(/private-name|private-model|private-endpoint/);
  });
});

describe("leases and integer budget", () => {
  it("settles concurrent slots out of order, once per reservation with its own fence", () => {
    const router = routerWith({ ...worker(mini), maxSlots: 2 });
    const a = router.reserveSlot(mini.id, privateEnvelope, 60);
    const b = router.reserveSlot(mini.id, publicEnvelope, 40);
    expect(b.fencingToken).toBeGreaterThan(a.fencingToken);
    expect(router.getStatus().budget).toMatchObject({ reservedMicroUsd: 100, remainingMicroUsd: 0 });
    expect(() => router.commitReservation(a.reservationId, b.fencingToken, 30)).toThrow("STALE_RESERVATION");
    expect(() => router.releaseReservation(b.reservationId, a.fencingToken)).toThrow("STALE_RESERVATION");
    expect(() => router.commitReservation(a.reservationId, a.fencingToken, 61)).toThrow("BUDGET_EXCEEDED");
    router.commitReservation(b.reservationId, b.fencingToken, 37);
    expect(() => router.commitReservation(b.reservationId, b.fencingToken, 37)).toThrow("STALE_RESERVATION");
    expect(router.getStatus().budget).toMatchObject({ spentMicroUsd: 37, reservedMicroUsd: 60, remainingMicroUsd: 3 });
    expect(router.routeEnvelope(privateEnvelope, { estimatedCostMicroUsd: 4 })).toMatchObject({ code: "BUDGET_EXCEEDED" });
    expect(() => router.reserveSlot(mini.id, publicEnvelope, 4)).toThrow("BUDGET_EXCEEDED");
    router.releaseReservation(a.reservationId, a.fencingToken);
    expect(() => router.releaseReservation(a.reservationId, a.fencingToken)).toThrow("STALE_RESERVATION");
    expect(router.getStatus().budget).toEqual({
      budgetMicroUsd: 100, spentMicroUsd: 37, reservedMicroUsd: 0, remainingMicroUsd: 63,
    });
    expect(router.getStatus().workers[0].activeSlots).toBe(0);
  });

  it("reclaims on lost heartbeat without resurrecting a stale lease after recovery", () => {
    let now = start;
    const router = new ComputeRouter({ budgetMicroUsd: 100, now: () => now, workers: [worker(mini), worker(openai)] });
    const first = router.reserveSlot(mini.id, privateEnvelope, 100);
    now += 15_001;
    expect(router.previewRoute({ ...privateEnvelope, estimatedCostMicroUsd: 100 })).toMatchObject({ code: "LOCAL_COMPUTE_UNAVAILABLE" });
    router.heartbeat(mini.id);
    const second = router.reserveSlot(mini.id, privateEnvelope, 100);
    expect(second.fencingToken).toBeGreaterThan(first.fencingToken);
    expect(() => router.commitReservation(first.reservationId, first.fencingToken, 1)).toThrow("STALE_RESERVATION");
    now += 15_001;
    router.heartbeat(openai.id);
    const status = router.getStatus();
    expect(status.workers[0]).toMatchObject({ activeSlots: 0, heartbeatExpired: true, status: "offline" });
    expect(status.budget.reservedMicroUsd).toBe(0);
    expect(router.routeEnvelope(privateEnvelope, { estimatedCostMicroUsd: 1 })).toMatchObject({ code: "LOCAL_COMPUTE_UNAVAILABLE" });
    expect(router.routeEnvelope(publicEnvelope, { estimatedCostMicroUsd: 1 })).toMatchObject({ allowed: true, worker: openai });
    router.heartbeat(mini.id);
    const third = router.reserveSlot(mini.id, privateEnvelope, 1);
    router.heartbeat(mini.id, "offline");
    router.registerWorker({ ...worker(mini), lastHeartbeatAt: new Date(now).toISOString() });
    expect(router.reserveSlot(mini.id, privateEnvelope, 1).fencingToken).toBeGreaterThan(third.fencingToken);
    expect(() => router.commitReservation(third.reservationId, third.fencingToken, 1)).toThrow("STALE_RESERVATION");
  });

  it("expires a reservation independently of worker health", () => {
    let now = start;
    const router = new ComputeRouter({ budgetMicroUsd: 50, now: () => now, workers: [worker(mini)], reservationTtlMs: 200 });
    const first = router.reserveSlot(mini.id, privateEnvelope, 50);
    now += 200;
    expect(router.previewRoute({ ...privateEnvelope, estimatedCostMicroUsd: 50 })).toMatchObject({ allowed: true });
    expect(() => router.commitReservation(first.reservationId, first.fencingToken, 50)).toThrow("STALE_RESERVATION");
    expect(router.getStatus().budget.remainingMicroUsd).toBe(50);
  });

  it.each([-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("rejects invalid monetary input %s", value => {
    expect(() => new ComputeRouter({ budgetMicroUsd: value })).toThrow();
    expect(() => routerWith({ ...worker(mini), costPer1kTokensMicroUsd: value })).toThrow();
    const router = routerWith(worker(mini));
    expect(() => router.routeEnvelope(publicEnvelope, { estimatedCostMicroUsd: value })).toThrow();
    const slot = router.reserveSlot(mini.id, privateEnvelope, 10);
    expect(() => router.commitReservation(slot.reservationId, slot.fencingToken, value)).toThrow();
    expect(router.getStatus().budget.reservedMicroUsd).toBe(10);
  });

  it("handles exact safe-integer limits without floating point drift", () => {
    const max = Number.MAX_SAFE_INTEGER;
    const router = new ComputeRouter({ budgetMicroUsd: max, workers: [worker(mini), worker(gpu)], now: () => start });
    const held = router.reserveSlot(mini.id, privateEnvelope, max - 1);
    expect(router.previewRoute({ ...publicEnvelope, estimatedCostMicroUsd: max })).toMatchObject({ code: "BUDGET_EXCEEDED" });
    const last = router.reserveSlot(gpu.id, privateEnvelope, 1);
    router.commitReservation(held.reservationId, held.fencingToken, max - 1);
    router.commitReservation(last.reservationId, last.fencingToken, 1);
    expect(router.getStatus().budget).toEqual({
      budgetMicroUsd: max, spentMicroUsd: max, reservedMicroUsd: 0, remainingMicroUsd: 0,
    });
  });
});

it("uses a shared, resettable server registry with offline defaults and an integer budget", () => {
  vi.stubEnv("SWITCHYARD_COMPUTE_BUDGET_MICRO_USD", "77");
  const router = getComputeRouter();
  expect(router.getStatus().workers).toHaveLength(5);
  expect(router.getStatus().workers.every(w => w.status === "offline")).toBe(true);
  expect(router.getStatus().budget.budgetMicroUsd).toBe(77);
  router.heartbeat("local-ollama");
  expect(getComputeRouter().previewRoute({ ...privateEnvelope, estimatedCostMicroUsd: 77 })).toMatchObject({ allowed: true });
  resetComputeRouter();
  vi.stubEnv("SWITCHYARD_COMPUTE_BUDGET_MICRO_USD", "77.01");
  expect(() => getComputeRouter()).toThrow();
});
