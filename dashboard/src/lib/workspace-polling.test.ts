import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppDeployment, Service } from "./dokploy";
import type { ServiceLifecycleAction, ServiceLifecycleEvent } from "./service-lifecycle";
import { mergeServiceSnapshot, startWorkspacePolling, type ServiceSnapshot, type WorkspaceData } from "./workspace-polling";
import { resolveServiceState } from "./service-meta";
const deployment = (status: string, id = "old") => ({ deploymentId: id, status, createdAt: id === "old" ? "2026-01-01" : "2026-01-02" }) as AppDeployment;
const service = (patch: Partial<Service> = {}) => ({
  id: "app", projectId: "one", kind: "application", status: "done",
  runtime: { health: "running", running: 1, total: 1, desired: 1 }, deployments: [deployment("done")], ...patch,
}) as Service;
const workspace = (services = [service()]): WorkspaceData => ({
  services, projects: [{ projectId: "one" }, { projectId: "two" }] as WorkspaceData["projects"], graph: { edges: [], warnings: {} },
});
function deferred<T>() {
  let resolve!: (data: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
function setup(initial = workspace(), visible = true) {
  const requests: (ReturnType<typeof deferred<WorkspaceData | ServiceSnapshot>> & { signal: AbortSignal; ids: string[] | null })[] = [];
  const load = vi.fn<Parameters<typeof startWorkspacePolling>[0]["load"]>((ids, signal) => {
    const request = { ...deferred<WorkspaceData | ServiceSnapshot>(), ids, signal };
    requests.push(request);
    return request.promise;
  });
  const onData = vi.fn();
  const onError = vi.fn();
  const poller = startWorkspacePolling({ initial, load, onData, onError, visible });
  const action = (action: ServiceLifecycleAction, phase: ServiceLifecycleEvent["phase"] = "start", requestId = 1) =>
    poller.lifecycle({ action, phase, serviceId: "app", requestId });
  return { poller, requests, load, onData, onError, action };
}
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-01-01")); });
afterEach(() => vi.useRealTimers());

describe("shared workspace polling", () => {
  it("never restores a duplicate name's runtime through a single-service refresh", () => {
    const current = workspace([service({ appName: "one", serverId: null }),
      service({ id: "other", projectId: "two", appName: "same", runtimeObservedAt: 20, serverId: null })]);
    const update = service({ appName: "same", serverId: null, runtimeObservedAt: 30 });
    const next = mergeServiceSnapshot(current, { serviceIds: ["app"], services: [update] });
    expect(next.services).toHaveLength(2);
    for (const item of next.services) {
      expect(item.runtime).toBeUndefined();
      expect(item.runtimeObservedAt).toBeUndefined();
    }
    const remote = workspace([current.services[0], service({ ...current.services[1], serverId: "remote" })]);
    expect(mergeServiceSnapshot(remote, { serviceIds: ["app"], services: [update] }).services[0].runtime?.health).toBe("running");
    expect(current.services[1].runtimeObservedAt).toBe(20);
  });

  it("refreshes idle services slowly and never overlaps a slow request", async () => {
    const { requests, load, poller } = setup();
    await vi.advanceTimersByTimeAsync(19_999);
    expect(load).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(requests[0].ids).toBeNull();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(load).toHaveBeenCalledTimes(1);
    requests[0].resolve(workspace());
    await vi.advanceTimersByTimeAsync(20_000);
    expect(load).toHaveBeenCalledTimes(2);
    poller.close();
  });
  it("keeps the size of a project's volumes, which a refresh does not contain", async () => {
    const initial = workspace();
    const { requests, onData, poller } = setup({ ...initial, projects: [{ ...initial.projects[0], volumeSizeBytes: 4096 }, initial.projects[1]] });
    await vi.advanceTimersByTimeAsync(20_000);
    requests[0].resolve(workspace());
    await vi.advanceTimersByTimeAsync(0);
    expect(onData.mock.lastCall?.[0].projects).toEqual([{ projectId: "one", volumeSizeBytes: 4096 }, { projectId: "two" }]);
    poller.close();
  });
  it("polls only active services quickly, then returns to slow polling when done", async () => {
    const { requests, load, poller } = setup(workspace([service({ deployments: [deployment("queued")] })]));
    await vi.advanceTimersByTimeAsync(2500);
    expect(requests[0].ids).toEqual(["app"]);
    requests[0].resolve({ serviceIds: ["app"], services: [service({ status: "running" })] });
    await vi.advanceTimersByTimeAsync(2500);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(requests[1].ids).toBeNull();
    poller.close();
  });
  it("keeps the open drawer in fast scope outside the selected project", async () => {
    const { requests, poller } = setup(workspace([service({ projectId: "two", deployments: [deployment("running")] })]));
    poller.setScope("one", "app");
    await vi.advanceTimersByTimeAsync(2500);
    expect(requests[0].ids).toEqual(["app"]);
    poller.close();
  });
  it("shows Stopping immediately, ignores a pre-action response, and reconciles 0/0", async () => {
    const { action, requests, onData, poller } = setup();
    action("stop");
    expect(onData.mock.lastCall?.[0].services[0].pendingAction).toBe("stop");
    await vi.advanceTimersByTimeAsync(2500);
    action("stop", "success");
    expect(requests[0].signal.aborted).toBe(true);
    requests[0].resolve(workspace());
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(2);
    expect(onData.mock.lastCall?.[0].services[0].pendingAction).toBe("stop");
    requests[1].resolve({ serviceIds: ["app"], services: [service({ runtime: { health: "not-running", running: 0, total: 0, desired: 0 } })] });
    await vi.advanceTimersByTimeAsync(0);
    expect(onData.mock.lastCall?.[0].services[0].pendingAction).toBeUndefined();
    expect(onData.mock.lastCall?.[0].services[0].runtime.running).toBe(0);
    poller.close();
  });
  it.each(["deploy", "redeploy", "rollback"] as const)("does not settle %s on an old succeeded row", async (kind) => {
    const { action, requests, onData, poller } = setup();
    action(kind);
    action(kind, "success");
    await vi.advanceTimersByTimeAsync(0);
    requests[0].resolve({ serviceIds: ["app"], services: [service()] });
    await vi.advanceTimersByTimeAsync(2500);
    expect(onData.mock.lastCall?.[0].services[0].pendingAction).toBe(kind);
    requests[1].resolve({ serviceIds: ["app"], services: [service({ status: "running", deployments: [deployment("done", "new")] })] });
    await vi.advanceTimersByTimeAsync(0);
    expect(onData.mock.lastCall?.[0].services[0].pendingAction).toBeUndefined();
    poller.close();
  });
  it("reconciles action rejection without losing current server data", async () => {
    const { action, onData, requests, poller } = setup();
    action("stop");
    action("stop", "error");
    expect(onData.mock.lastCall?.[0].services[0].pendingAction).toBeUndefined();
    expect(onData.mock.lastCall?.[0].services[0].runtime.running).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(1);
    poller.close();
  });
  it("ignores old action completions and coalesces simultaneous refreshes", async () => {
    const { action, onData, requests, poller } = setup();
    action("stop");
    action("start", "start", 2);
    action("stop", "success");
    expect(onData.mock.lastCall?.[0].services[0].pendingAction).toBe("start");
    action("start", "success", 2);
    poller.lifecycle({ serviceId: "second", action: "deploy", phase: "start", requestId: 3 });
    poller.lifecycle({ serviceId: "second", action: "deploy", phase: "success", requestId: 3 });
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(1);
    requests[0].resolve(workspace());
    await vi.advanceTimersByTimeAsync(0);
    expect(onData.mock.lastCall?.[0].services[0].pendingAction).toBeUndefined();
    poller.close();
  });
  it("pauses hidden tabs, aborts stale responses, and refreshes once on return", async () => {
    const { requests, load, onData, poller } = setup(workspace(), false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).not.toHaveBeenCalled();
    poller.setVisible(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(requests[0].ids).toBeNull();
    poller.setVisible(false);
    expect(requests[0].signal.aborted).toBe(true);
    poller.setVisible(true);
    requests[0].resolve(workspace([]));
    await vi.advanceTimersByTimeAsync(0);
    expect(onData).not.toHaveBeenCalled();
    expect(requests).toHaveLength(2);
    requests[1].resolve(workspace());
    await vi.advanceTimersByTimeAsync(0);
    expect(onData).toHaveBeenCalledTimes(1);
    poller.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests).toHaveLength(2);
  });
  it("preserves optimistic state across route refreshes and discards older requests", async () => {
    const { action, poller, requests, onData } = setup();
    action("stop");
    action("stop", "success");
    await vi.advanceTimersByTimeAsync(0);
    poller.replace(workspace());
    expect(onData.mock.lastCall?.[0].services[0].pendingAction).toBe("stop");
    const count = onData.mock.calls.length;
    requests[0].resolve(workspace([]));
    await vi.advanceTimersByTimeAsync(0);
    expect(onData).toHaveBeenCalledTimes(count);
    poller.close();
  });
  it("backs off failures while retaining data and resets after success", async () => {
    const { action, poller, requests, onData, onError } = setup();
    action("deploy");
    action("deploy", "success");
    await vi.advanceTimersByTimeAsync(0);
    requests[0].reject(new Error("offline"));
    await vi.advanceTimersByTimeAsync(4999);
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onData.mock.lastCall?.[0].services).toHaveLength(1);
    requests[1].resolve(workspace([service({ deployments: [deployment("running", "new")] })]));
    await vi.advanceTimersByTimeAsync(2500);
    expect(requests).toHaveLength(3);
    poller.close();
  });
  it("clears stale runtime after an outage, retains history and recovers with the next poll", async () => {
    const { requests, onData, poller } = setup();
    await vi.advanceTimersByTimeAsync(20_000);
    requests[0].reject(new Error("offline"));
    await vi.advanceTimersByTimeAsync(0);
    const current = (): Service => onData.mock.lastCall?.[0].services[0];
    expect(current().deployments).toEqual([deployment("done")]);
    expect(resolveServiceState(current().status, current().runtime, current())).toBe("unknown");
    await vi.advanceTimersByTimeAsync(40_000);
    requests[1].resolve(workspace());
    await vi.advanceTimersByTimeAsync(0);
    expect(resolveServiceState(current().status, current().runtime, current())).toBe("running");
    poller.close();
  });

  it("clears only the services covered by a failed partial refresh", async () => {
    const { requests, onData, poller } = setup(workspace([
      service({ deployments: [deployment("running")] }), service({ id: "other" }),
    ]));
    await vi.advanceTimersByTimeAsync(2500);
    expect(requests[0].ids).toEqual(["app"]);
    requests[0].reject(new Error("offline"));
    await vi.advanceTimersByTimeAsync(0);
    const services = onData.mock.lastCall?.[0].services;
    expect(services[0].runtime).toBeUndefined();
    expect(services[1].runtime.running).toBe(1);
    poller.close();
  });

  it("removes deleted services only after the server confirms absence", async () => {
    const { action, poller, requests, onData } = setup();
    action("delete");
    expect(onData.mock.lastCall?.[0].services).toHaveLength(1);
    action("delete", "success");
    await vi.advanceTimersByTimeAsync(0);
    requests[0].resolve({ serviceIds: ["app"], services: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(onData.mock.lastCall?.[0].services).toEqual([]);
    poller.close();
  });
  it("expires accepted but unobservable actions", async () => {
    const { action, poller, requests, onData } = setup();
    action("deploy");
    action("deploy", "success");
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(120_000);
    requests[0].resolve(workspace());
    await vi.advanceTimersByTimeAsync(0);
    expect(onData.mock.lastCall?.[0].services[0].pendingAction).toBeUndefined();
    poller.close();
  });
  it.each(["stop", "deploy", "restart"] as const)("ends %s after two minutes when the server can't be reached", async (kind) => {
    const { action, load, onData, poller } = setup();
    action(kind);
    action(kind, "success");
    load.mockImplementation(() => Promise.reject(new Error("offline")));
    await vi.advanceTimersByTimeAsync(110_000);
    expect(onData.mock.lastCall?.[0].services[0].pendingAction).toBe(kind);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(onData.mock.lastCall?.[0].services[0].pendingAction).toBeUndefined();
    expect(onData.mock.lastCall?.[0].services[0].runtime).toBeUndefined();
    poller.close();
  });
  it("preserves unrelated services and prunes deleted graph edges", () => {
    const other = service({ id: "other" });
    const current = workspace([service(), other]);
    current.graph.edges = [{ source: "app", target: "other" }] as WorkspaceData["graph"]["edges"];
    const next = mergeServiceSnapshot(current, { serviceIds: ["app"], services: [] });
    expect(next.services).toEqual([other]);
    expect(next.graph.edges).toEqual([]);
    expect(current.services).toHaveLength(2);
  });
});

describe("deployment and runtime reconciliation", () => {
  it.each([
    { health: "not-running", running: 0, total: 0 },
    { health: "checking", running: 1, total: 1 },
    { health: "degraded", running: 1, total: 2 },
    { health: "running", running: 0, total: 1 },
  ] as const)("watches Compose startup after completion with %j", async (runtime) => {
    const { action, requests, onData, poller } = setup();
    action("deploy");
    action("deploy", "success");
    await vi.advanceTimersByTimeAsync(0);
    const stack = service({ kind: "compose", deployments: [deployment("done", "new")], runtime });
    requests[0].resolve({ serviceIds: ["app"], services: [stack] });
    await vi.advanceTimersByTimeAsync(2500);
    expect(onData.mock.lastCall?.[0].services[0].pendingAction).toBe("deploy");
    requests[1].resolve({ serviceIds: ["app"], services: [
      service({ ...stack, runtime: { health: "running", running: 1, total: 2 } }),
    ] });
    await vi.advanceTimersByTimeAsync(0);
    expect(onData.mock.lastCall?.[0].services[0].pendingAction).toBeUndefined();
    poller.close();
  });

  it("keeps polling after deploy completion until Swarm replicas converge", async () => {
    const { action, requests, onData, poller } = setup();
    action("deploy");
    action("deploy", "success");
    await vi.advanceTimersByTimeAsync(0);
    const starting = service({ deployments: [deployment("done", "new")], runtime: { running: 0, desired: 1, total: 1, health: "not-running" } });
    requests[0].resolve({ serviceIds: ["app"], services: [starting] });
    await vi.advanceTimersByTimeAsync(2500);
    expect(onData.mock.lastCall?.[0].services[0].pendingAction).toBe("deploy");
    expect(requests[1].ids).toEqual(["app"]);
    requests[1].resolve({ serviceIds: ["app"], services: [service({ deployments: [deployment("done", "new")] })] });
    await vi.advanceTimersByTimeAsync(0);
    expect(onData.mock.lastCall?.[0].services[0].pendingAction).toBeUndefined();
    poller.close();
  });

  it("shows the real state of an app that crashes after its deployment finished, and sees it recover", async () => {
    const { action, load, onData, poller } = setup();
    const answer = (status: string, running = 0) => load.mockImplementation(async () => ({ serviceIds: ["app"], services: [
      service({ deployments: [deployment(status, "new")], runtime: { running, desired: 1, total: 1, health: running ? "running" : "not-running" } }),
    ] }));
    const pending = () => onData.mock.lastCall?.[0].services[0].pendingAction;
    answer("running");
    action("deploy");
    action("deploy", "success");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pending()).toBe("deploy");
    answer("done");
    await vi.advanceTimersByTimeAsync(12_000);
    expect(pending()).toBe("deploy");
    await vi.advanceTimersByTimeAsync(18_000);
    expect(pending()).toBeUndefined();
    // Still refreshed quickly: some apps only take long to start.
    answer("done", 1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onData.mock.lastCall?.[0].services[0].runtime.running).toBe(1);
    poller.close();
  });

  it("also watches replicas for deployments started outside this tab, with a bounded convergence window", async () => {
    const starting = service({ runtime: { running: 0, desired: 1, total: 1, health: "not-running" } });
    const { requests, poller } = setup(workspace([starting]));
    await vi.advanceTimersByTimeAsync(2500);
    expect(requests[0].ids).toEqual(["app"]);
    await vi.advanceTimersByTimeAsync(120_000);
    requests[0].resolve(workspace([starting]));
    await vi.advanceTimersByTimeAsync(19_999);
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests[1].ids).toBeNull();
    poller.close();
  });

  it.each(["start", "restart", "deploy", "redeploy", "rollback"] as const)("stops masking a new failed deployment after %s", async (kind) => {
    const { action, requests, onData, poller } = setup();
    action(kind);
    action(kind, "success");
    await vi.advanceTimersByTimeAsync(0);
    requests[0].resolve(workspace([service({ deployments: [deployment("error", "new")], runtime: { running: 0, desired: 1, total: 1, health: "not-running" } })]));
    await vi.advanceTimersByTimeAsync(0);
    expect(onData.mock.lastCall?.[0].services[0].pendingAction).toBeUndefined();
    poller.close();
  });

  it("rechecks late route props immediately so stale server renders cannot linger", async () => {
    const { requests, onData, poller } = setup();
    poller.replace(workspace([service({ runtime: { running: 0, desired: 0, total: 0, health: "not-running" } })]));
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(1);
    requests[0].resolve(workspace());
    await vi.advanceTimersByTimeAsync(0);
    expect(onData.mock.lastCall?.[0].services[0].runtime.running).toBe(1);
    poller.close();
  });
});

describe("the current state after a change", () => {
  const busy = () => workspace([service({ deployments: [deployment("running")] })]);

  it("is fetched at once and completely, and once more soon because deployments start later", async () => {
    const { requests, load, onData, poller } = setup(busy());
    await vi.advanceTimersByTimeAsync(2500);
    expect(requests[0].ids).toEqual(["app"]);
    const fetched = poller.refresh();
    expect(requests[0].signal.aborted).toBe(true);
    requests[0].resolve({ serviceIds: ["app"], services: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(onData).not.toHaveBeenCalled();
    expect(requests[1].ids).toBeNull();
    requests[1].resolve(workspace([service({ name: "New name" })]));
    await expect(fetched).resolves.toBe(true);
    expect(onData.mock.lastCall?.[0].services[0].name).toBe("New name");
    await vi.advanceTimersByTimeAsync(2500);
    expect(load).toHaveBeenCalledTimes(3);
    requests[2].resolve(workspace());
    await vi.advanceTimersByTimeAsync(19_999);
    expect(load).toHaveBeenCalledTimes(3);
    poller.close();
  });

  it("is fetched at once, also if the address changes in the same moment", async () => {
    const { requests, poller } = setup();
    const fetched = poller.refresh();
    poller.setScope("one", "app");
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(1);
    requests[0].resolve(workspace());
    await expect(fetched).resolves.toBe(true);
    poller.close();
  });

  it("is fetched completely the second time too, also while an app is building", async () => {
    const { requests, load, poller } = setup(busy());
    void poller.refresh();
    await vi.advanceTimersByTimeAsync(0);
    requests[0].resolve(busy());
    await vi.advanceTimersByTimeAsync(2500);
    expect(requests[1].ids).toBeNull();
    requests[1].resolve(busy());
    await vi.advanceTimersByTimeAsync(2500);
    expect(load).toHaveBeenCalledTimes(3);
    expect(requests[2].ids).toEqual(["app"]);
    poller.close();
  });

  it("is asked for again soon and completely if the server didn't answer", async () => {
    const { requests, load, poller } = setup();
    const fetched = poller.refresh();
    await vi.advanceTimersByTimeAsync(0);
    requests[0].reject(new Error("offline"));
    await expect(fetched).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(load).toHaveBeenCalledTimes(2);
    expect(requests[1].ids).toBeNull();
    requests[1].resolve(workspace());
    await vi.advanceTimersByTimeAsync(19_999);
    expect(load).toHaveBeenCalledTimes(2);
    poller.close();
  });

  it("is fetched once for several changes, however they interrupt each other", async () => {
    const { action, requests, poller } = setup(busy());
    const answers = Promise.all([poller.refresh(), poller.refresh()]);
    await vi.advanceTimersByTimeAsync(0);
    action("restart");
    requests[0].resolve(workspace([]));
    action("restart", "success");
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(2);
    expect(requests[1].ids).toBeNull();
    requests[1].resolve(workspace());
    await expect(answers).resolves.toEqual([true, true]);
    poller.close();
  });

  it("is fetched when a hidden tab is visible again", async () => {
    const { requests, load, poller } = setup(workspace(), false);
    const fetched = poller.refresh();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).not.toHaveBeenCalled();
    poller.setVisible(true);
    await vi.advanceTimersByTimeAsync(0);
    requests[0].resolve(workspace());
    await expect(fetched).resolves.toBe(true);
    poller.close();
  });

  it("is reported as missing if the server doesn't answer or the page closes", async () => {
    const { requests, poller } = setup();
    const failed = poller.refresh();
    await vi.advanceTimersByTimeAsync(0);
    requests[0].reject(new Error("offline"));
    await expect(failed).resolves.toBe(false);
    const closed = poller.refresh();
    poller.close();
    await expect(closed).resolves.toBe(false);
    await expect(poller.refresh()).resolves.toBe(false);
  });

  it("holds the size of the volumes only for those who need it", async () => {
    const { requests, load, onData, poller } = setup();
    void poller.refresh();
    void poller.refresh(true);
    void poller.refresh();
    await vi.advanceTimersByTimeAsync(0);
    const measured = workspace();
    measured.projects[0].volumeSizeBytes = 4096;
    requests[0].resolve(measured);
    await vi.advanceTimersByTimeAsync(2500);
    requests[1].resolve(workspace());
    await vi.advanceTimersByTimeAsync(0);
    expect(load.mock.calls.map(([, , volumes]) => volumes)).toEqual([true, false]);
    expect(onData.mock.lastCall?.[0].projects[0].volumeSizeBytes).toBe(4096);
    poller.close();
  });
});
