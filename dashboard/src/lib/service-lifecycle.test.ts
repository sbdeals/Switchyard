import { afterEach, describe, expect, it, vi } from "vitest";
import { runServiceLifecycle, subscribeServiceLifecycle, type ServiceLifecycleEvent } from "./service-lifecycle";

const subscriptions: Array<() => void> = [];
function observe() {
  const events: ServiceLifecycleEvent[] = [];
  subscriptions.push(subscribeServiceLifecycle((event) => events.push(event)));
  return events;
}

afterEach(() => {
  subscriptions.splice(0).forEach((unsubscribe) => unsubscribe());
});

describe("service lifecycle events", () => {
  it("announces the transitional state before invoking the request", async () => {
    const events = observe();
    const result = { ok: true, id: "deployment" };
    const request = vi.fn(async () => {
      expect(events).toEqual([expect.objectContaining({ serviceId: "app", action: "deploy", phase: "start" })]);
      return result;
    });

    expect(await runServiceLifecycle("app", "deploy", request)).toBe(result);
    expect(events.map((event) => event.phase)).toEqual(["start", "success"]);
    expect(events[1].requestId).toBe(events[0].requestId);
    expect(request).toHaveBeenCalledOnce();
  });

  it("publishes error for an unsuccessful result without exposing result contents", async () => {
    const events = observe();
    const failure = { ok: false, error: "private error contents" };

    expect(await runServiceLifecycle("app", "stop", async () => failure)).toBe(failure);
    expect(events.map((event) => event.phase)).toEqual(["start", "error"]);
    expect(JSON.stringify(events)).not.toContain(failure.error);
  });

  it("publishes error and rethrows the original rejection", async () => {
    const events = observe();
    const failure = new Error("Request failed");

    await expect(runServiceLifecycle("db", "start", async () => { throw failure; })).rejects.toBe(failure);
    expect(events.map((event) => event.phase)).toEqual(["start", "error"]);
    expect(events[1].requestId).toBe(events[0].requestId);
  });

  it("assigns increasing IDs and preserves them when concurrent actions finish out of order", async () => {
    const events = observe();
    let finishFirst!: (value: { ok: boolean }) => void;
    const first = runServiceLifecycle("app", "stop", () => new Promise((resolve) => { finishFirst = resolve; }));
    await runServiceLifecycle("app", "start", async () => ({ ok: true }));
    const firstId = events[0].requestId;
    const secondId = events[1].requestId;
    expect(secondId).toBeGreaterThan(firstId);
    expect(events[2]).toMatchObject({ action: "start", phase: "success", requestId: secondId });

    finishFirst({ ok: true });
    await first;
    expect(events[3]).toMatchObject({ action: "stop", phase: "success", requestId: firstId });
  });

  it("unsubscribes observers without affecting other consumers", async () => {
    const events = observe();
    const removed = vi.fn();
    const unsubscribe = subscribeServiceLifecycle(removed);
    unsubscribe();
    unsubscribe();

    await runServiceLifecycle("app", "delete", async () => ({ ok: true }));
    expect(removed).not.toHaveBeenCalled();
    expect(events).toHaveLength(2);
  });

  it("does not let a failed status observer block an action or other observers", async () => {
    subscriptions.push(subscribeServiceLifecycle(() => { throw new Error("observer failed"); }));
    const events = observe();
    const request = vi.fn(async () => ({ ok: true }));

    await expect(runServiceLifecycle("app", "rollback", request)).resolves.toEqual({ ok: true });
    expect(request).toHaveBeenCalledOnce();
    expect(events.map((event) => event.phase)).toEqual(["start", "success"]);
  });
});
