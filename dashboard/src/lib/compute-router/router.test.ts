import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ComputeRouter, getComputeRouter, isWorkerKind, resetComputeRouter,
  type ComputeWorker, type WorkerRef,
} from "./index";
import { selectRoute } from "./policy";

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
  it("can narrow a public preview to self-hosted workers without changing automatic routing", () => {
    const router = routerWith(worker(openai), worker(mesh));
    const input = { ...publicEnvelope, preferredWorkerKind: openai.kind, estimatedCostMicroUsd: 1 };
    const before = router.getStatus();
    expect(router.previewRoute({ ...input, privacyTier: "local" })).toEqual({ allowed: true, worker: mesh });
    expect(router.previewRoute(input)).toEqual({ allowed: true, worker: openai });
    expect(router.getStatus()).toEqual(before);
    router.heartbeat(mesh.id, "offline");
    expect(router.previewRoute({ ...input, privacyTier: "local" })).toMatchObject({
      allowed: false, code: "LOCAL_COMPUTE_UNAVAILABLE",
    });
    expect(router.routeEnvelope(publicEnvelope, input)).toMatchObject({ allowed: true, worker: openai });
  });

  it.each(["tee", "policy"] as const)("does not infer a %s guarantee from an online provider", privacyTier => {
    const router = routerWith(worker(openai), worker(mini));
    const before = router.getStatus();
    for (const dataClass of ["public", "internal", "private", "restricted-pii"] as const) {
      expect(router.previewRoute({ dataClass, privacyTier, preferredWorkerKind: openai.kind, estimatedCostMicroUsd: 0 }))
        .toMatchObject({ allowed: false, code: "COMPUTE_UNAVAILABLE" });
    }
    expect(router.getStatus()).toEqual(before);
  });

  it("rejects unknown privacy tiers and never invokes tier getters", () => {
    const router = routerWith(worker(openai));
    const input = { ...publicEnvelope, estimatedCostMicroUsd: 0 };
    expect(() => router.previewRoute({ ...input, privacyTier: "LOCAL" as "local" })).toThrow("Invalid privacy tier");
    const get = vi.fn(() => "local");
    const accessor = Object.defineProperty(input, "privacyTier", { get, enumerable: true });
    expect(() => router.previewRoute(accessor)).toThrow("Invalid router field");
    expect(get).not.toHaveBeenCalled();
  });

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

  it("requires explicit data properties across direct, preferred and preview routes", () => {
    const router = routerWith(worker(openai), worker(mini));
    const request = { estimatedCostMicroUsd: 1, preferredWorkerKind: openai.kind };
    const before = router.getStatus();
    const inherited = Object.assign(Object.create({ dataClass: "public" }), request, { id: "event" });
    const getter = vi.fn(() => "public" as const);
    const accessor = Object.defineProperty({ id: "event", ...request }, "dataClass", { get: getter });
    const hidden = Object.defineProperty({ id: "event", ...request }, "dataClass", { value: "public" });
    const forged = new Proxy({ ...privateEnvelope, ...request }, {
      getOwnPropertyDescriptor(target, key) {
        return key === "dataClass"
          ? { enumerable: true, configurable: true, value: "public" }
          : Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    for (const input of [
      inherited, accessor, hidden, forged, ...["Private", "restricted-pii ", " public", "__proto__", "constructor", ["public"]]
        .map(dataClass => ({ ...request, id: "event", dataClass })),
    ]) {
      expect(() => router.previewRoute(input)).toThrow();
      expect(() => router.routeEnvelope(input, request)).toThrow();
      expect(() => router.reserveSlot(openai.id, input, 1)).toThrow();
    }
    expect(getter).not.toHaveBeenCalled();
    const inheritedKind = Object.assign(Object.create({ preferredWorkerKind: openai.kind }),
      publicEnvelope, { estimatedCostMicroUsd: 1 });
    expect(router.previewRoute(inheritedKind)).toEqual({ allowed: true, worker: mini });
    expect(router.getStatus()).toEqual(before);
  });

  it("rejects inherited identities, getters and sparse capability lists at enrollment", () => {
    const router = new ComputeRouter(Object.assign(Object.create({ workers: [worker(mini)] }), { budgetMicroUsd: 100 }));
    expect(() => router.registerWorker(Object.create(worker(mini)))).toThrow();
    expect(() => router.registerWorker(new Proxy(worker(mini), {}))).toThrow();
    expect(() => router.registerWorker({ ...worker(mini), get locality() { return "local" as const; } } as ComputeWorker)).toThrow();
    expect(() => router.registerWorker({ ...worker(mini), supportsDataClasses: new Array(3) })).toThrow();
    expect(router.getStatus().workers).toEqual([]);
  });

  it("cannot switch a verified local identity to cloud during policy selection", () => {
    const status = routerWith(worker(mini)).getStatus();
    const candidate = { ...status.workers[0] };
    const input = { ...privateEnvelope, estimatedCostMicroUsd: 1, preferredWorkerKind: openai.kind };
    const kind = vi.fn().mockReturnValueOnce(mini.kind).mockReturnValueOnce(mini.kind).mockReturnValue(openai.kind);
    const locality = vi.fn().mockReturnValueOnce("local").mockReturnValueOnce("local").mockReturnValue("cloud");
    const forged = Object.defineProperties({ ...candidate }, { kind: { get: kind }, locality: { get: locality } });
    expect(() => selectRoute({ ...status, workers: [forged] }, input)).toThrow();
    expect(kind).not.toHaveBeenCalled();
    expect(locality).not.toHaveBeenCalled();
    Object.defineProperty(candidate, "status", { get() {
      Object.assign(candidate, openai);
      return "online";
    } });
    expect(selectRoute({ ...status, workers: [candidate] }, input)).toEqual({ allowed: true, worker: mini });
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
  it("publishes only after checking the lease and budget, fencing all reentrant router calls", () => {
    const router = routerWith(worker(mini));
    const { reservationId, fencingToken } = router.reserveSlot(mini.id, privateEnvelope, 100);
    const publish = vi.fn(() => {
      for (const nested of [
        () => router.getStatus(),
        () => router.previewRoute({ ...privateEnvelope, estimatedCostMicroUsd: 0 }),
        () => router.routeEnvelope(publicEnvelope, { estimatedCostMicroUsd: 0 }),
        () => router.reserveSlot(mini.id, publicEnvelope, 0),
        () => router.registerWorker(worker(gpu)),
        () => router.heartbeat(mini.id, "offline"),
        () => router.releaseReservation(reservationId, fencingToken),
        () => router.commitReservation(reservationId, fencingToken, 100),
      ]) expect(nested).toThrow("ROUTER_BUSY");
    });
    expect(() => router.commitReservation(reservationId, fencingToken + 1, 30, publish)).toThrow("STALE_RESERVATION");
    expect(() => router.commitReservation(reservationId, fencingToken, 101, publish)).toThrow("BUDGET_EXCEEDED");
    expect(() => router.commitReservation(reservationId, fencingToken, NaN, publish)).toThrow();
    expect(publish).not.toHaveBeenCalled();
    router.commitReservation(reservationId, fencingToken, 30, publish);
    expect(() => router.commitReservation(reservationId, fencingToken, 30, publish)).toThrow("STALE_RESERVATION");
    expect(publish).toHaveBeenCalledOnce();
    expect(router.getStatus().budget).toMatchObject({ spentMicroUsd: 30, reservedMicroUsd: 0, remainingMicroUsd: 70 });
  });

  it("does not charge on failed or asynchronous publication and leaves the reservation releasable", () => {
    const router = routerWith(worker(mini));
    const { reservationId, fencingToken } = router.reserveSlot(mini.id, privateEnvelope, 60);
    const before = router.getStatus();
    const commit = (write: () => void) => router.commitReservation(reservationId, fencingToken, 60, write);
    expect(() => commit(() => { throw new Error("storage"); })).toThrow("storage");
    let invoked = false;
    expect(() => commit(async () => { invoked = true; })).toThrow("synchronous");
    expect(invoked).toBe(false);
    expect(() => commit(() => Promise.reject(new Error("storage")))).toThrow("synchronous");
    expect(() => commit(() => ({ then: () => {} }))).toThrow("synchronous");
    expect(() => commit(function* () { yield 1; })).toThrow("synchronous");
    expect(router.getStatus()).toEqual(before);
    router.releaseReservation(reservationId, fencingToken);
    expect(router.getStatus().budget).toMatchObject({ spentMicroUsd: 0, reservedMicroUsd: 0, remainingMicroUsd: 100 });
  });

  it("fences across workers, including stale token reuse after offline and re-enrollment", () => {
    const router = routerWith(worker(mini), worker(openai));
    const local = router.reserveSlot(mini.id, privateEnvelope, 40);
    const cloud = router.reserveSlot(openai.id, publicEnvelope, 60);
    const before = router.getStatus();
    expect(cloud.fencingToken).toBeGreaterThan(local.fencingToken);
    expect(() => router.commitReservation(cloud.reservationId, local.fencingToken, 20)).toThrow("STALE_RESERVATION");
    expect(() => router.releaseReservation(local.reservationId, cloud.fencingToken)).toThrow("STALE_RESERVATION");
    expect(router.getStatus()).toEqual(before);
    router.heartbeat(mini.id, "offline", 1);
    router.registerWorker(worker(mini));
    const replacement = router.reserveSlot(mini.id, privateEnvelope, 40);
    expect(replacement.fencingToken).toBeGreaterThan(cloud.fencingToken);
    expect(() => router.commitReservation(local.reservationId, local.fencingToken, 40)).toThrow("STALE_RESERVATION");
    expect(() => router.releaseReservation(replacement.reservationId, local.fencingToken)).toThrow("STALE_RESERVATION");
    router.commitReservation(cloud.reservationId, cloud.fencingToken, 60);
    router.releaseReservation(replacement.reservationId, replacement.fencingToken);
    expect(router.getStatus().budget).toMatchObject({ reservedMicroUsd: 0, spentMicroUsd: 60, remainingMicroUsd: 40 });
  });

  it("does not wrap or reuse the final safe fencing token", () => {
    const router = routerWith(worker(mini), worker(gpu));
    Object.assign(router, { lastFence: Number.MAX_SAFE_INTEGER - 1 });
    const held = router.reserveSlot(mini.id, privateEnvelope, 40);
    expect(held.fencingToken).toBe(Number.MAX_SAFE_INTEGER);
    const before = router.getStatus();
    expect(() => router.reserveSlot(gpu.id, privateEnvelope, 50)).toThrow("fencing token exhausted");
    expect(router.getStatus()).toEqual(before);
    router.releaseReservation(held.reservationId, held.fencingToken);
    expect(router.getStatus().budget.remainingMicroUsd).toBe(100);
  });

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

  it("fails closed on invalid clocks or rollback after preview observed expiry", () => {
    let now = start;
    const router = new ComputeRouter({ budgetMicroUsd: 50, now: () => now, workers: [worker(mini)], reservationTtlMs: 100 });
    const held = router.reserveSlot(mini.id, privateEnvelope, 50);
    now += 100;
    expect(router.previewRoute({ ...privateEnvelope, estimatedCostMicroUsd: 50 })).toMatchObject({ allowed: true });
    for (now of [start, NaN, Infinity]) {
      expect(() => router.commitReservation(held.reservationId, held.fencingToken, 50)).toThrow();
      expect(() => router.reserveSlot(mini.id, privateEnvelope, 50)).toThrow();
    }
    now = start + 100;
    expect(() => router.releaseReservation(held.reservationId, held.fencingToken)).toThrow("STALE_RESERVATION");
    expect(router.getStatus().budget).toMatchObject({ spentMicroUsd: 0, remainingMicroUsd: 50 });
  });

  it("does not accept inherited costs or changing limits", () => {
    expect(() => new ComputeRouter(Object.create({ budgetMicroUsd: 100 }))).toThrow();
    expect(() => new ComputeRouter(new Proxy({ budgetMicroUsd: 100 }, {}))).toThrow();
    expect(() => new ComputeRouter({ get budgetMicroUsd() { return 100; } })).toThrow();
    const router = routerWith(worker(mini));
    const request = Object.create({ estimatedCostMicroUsd: 0 });
    expect(() => router.routeEnvelope(publicEnvelope, request)).toThrow();
    expect(() => router.previewRoute(Object.assign(request, publicEnvelope))).toThrow();
    expect(router.getStatus().budget.remainingMicroUsd).toBe(100);
  });

  it.each([-1, -0, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("rejects invalid monetary input %s", value => {
    expect(() => new ComputeRouter({ budgetMicroUsd: value })).toThrow();
    expect(() => routerWith({ ...worker(mini), costPer1kTokensMicroUsd: value })).toThrow();
    const router = routerWith(worker(mini));
    expect(() => router.previewRoute({ ...publicEnvelope, estimatedCostMicroUsd: value })).toThrow();
    expect(() => router.routeEnvelope(publicEnvelope, { estimatedCostMicroUsd: value })).toThrow();
    expect(() => router.reserveSlot(mini.id, privateEnvelope, value)).toThrow();
    const status = router.getStatus();
    expect(() => selectRoute({ ...status, budget: { ...status.budget, remainingMicroUsd: value } },
      { ...publicEnvelope, estimatedCostMicroUsd: 0 })).toThrow();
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
