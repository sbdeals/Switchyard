import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ containers: vi.fn(), services: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("dockerode", () => ({
  default: class {
    listContainers = mocks.containers;
    listServices = mocks.services;
  },
}));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  mocks.containers.mockResolvedValue([]);
  mocks.services.mockResolvedValue([]);
});
afterEach(() => vi.useRealTimers());

describe("Swarm runtime replicas", () => {
  it.each([
    { running: 0, desired: 0, health: "not-running" },
    { running: 0, desired: 2, health: "not-running" },
    { running: 1, desired: 2, health: "degraded" },
    { running: 2, desired: 2, health: "running" },
    { running: 3, desired: 2, health: "running" },
  ])("derives $health from $running/$desired replicas, ignoring historical local tasks", async ({ running, desired, health }) => {
    const { deriveSwarmRuntime } = await import("./docker");
    expect(deriveSwarmRuntime(["running", "running", "exited", "dead"], { running, desired }))
      .toEqual({ health, running, total: desired, desired });
  });

  it("reads worker replicas from the manager even with no local containers", async () => {
    mocks.services.mockResolvedValue([
      { Spec: { Name: "worker-app" }, ServiceStatus: { RunningTasks: 2, DesiredTasks: 3 } },
      { Spec: { Name: "stopped-app" }, ServiceStatus: { RunningTasks: 0, DesiredTasks: 0 } },
    ]);
    const { listRuntimeStates } = await import("./docker");
    const runtime = await listRuntimeStates();
    expect(runtime.swarm.size).toBe(0);
    expect(runtime.swarmReplicas?.get("worker-app")).toEqual({ running: 2, desired: 3 });
    expect(runtime.swarmReplicas?.get("stopped-app")).toEqual({ running: 0, desired: 0 });
    expect(mocks.services).toHaveBeenCalledWith({ status: true, abortSignal: expect.any(AbortSignal) });
  });

  it("preserves compose state and treats failed manager lookup as unavailable", async () => {
    mocks.containers.mockResolvedValue([
      { State: "running", Labels: { "com.docker.compose.project": "stack" } },
      { State: "exited", Labels: { "com.docker.swarm.service.name": "old-app" } },
    ]);
    mocks.services.mockRejectedValue(new Error("not a swarm manager"));
    const { listRuntimeStates } = await import("./docker");
    const runtime = await listRuntimeStates();
    expect(runtime.compose.get("stack")).toEqual(["running"]);
    expect(runtime.swarm.get("old-app")).toEqual(["exited"]);
    expect(runtime.swarmReplicas).toBeUndefined();
    expect(runtime.stackReplicas).toBeUndefined();
  });

  it("aggregates worker replicas across every service with the exact stack namespace", async () => {
    mocks.containers.mockResolvedValue([
      { State: "exited", Labels: { "com.docker.stack.namespace": "stack" } },
      { State: "running", Labels: { "com.docker.stack.namespace": "stack-other" } },
    ]);
    mocks.services.mockResolvedValue([
      { Spec: { Name: "stack_api", Labels: { "com.docker.stack.namespace": "stack" } }, ServiceStatus: { RunningTasks: 2, DesiredTasks: 3 } },
      { Spec: { Name: "stack_worker", Labels: { "com.docker.stack.namespace": "stack" } }, ServiceStatus: { RunningTasks: 1, DesiredTasks: 1 } },
      { Spec: { Name: "stack_job", Labels: { "com.docker.stack.namespace": "stack" } }, ServiceStatus: { RunningTasks: 0, DesiredTasks: 0 } },
      { Spec: { Name: "stack-other_api", Labels: { "com.docker.stack.namespace": "stack-other" } }, ServiceStatus: { RunningTasks: 5, DesiredTasks: 5 } },
    ]);
    const { listRuntimeStates } = await import("./docker");
    const runtime = await listRuntimeStates();
    expect(runtime.stackReplicas?.get("stack")).toEqual({ running: 3, desired: 4 });
    expect(runtime.stackReplicas?.get("stack-other")).toEqual({ running: 5, desired: 5 });
    expect(runtime.compose.get("stack")).toEqual(["exited"]);
    expect(runtime.swarmReplicas?.get("stack_api")).toEqual({ running: 2, desired: 3 });
  });

  it.each([true, false])("keeps stack aggregates unavailable if any service lacks counts (missing first: %s)", async (missingFirst) => {
    const known = { Spec: { Name: "stack_api", Labels: { "com.docker.stack.namespace": "stack" } }, ServiceStatus: { RunningTasks: 0, DesiredTasks: 0 } };
    const missing = { Spec: { Name: "stack_worker", Labels: { "com.docker.stack.namespace": "stack" } } };
    mocks.services.mockResolvedValue(missingFirst ? [missing, known] : [known, missing]);
    const { listRuntimeStates } = await import("./docker");
    const runtime = await listRuntimeStates();
    expect(runtime.stackReplicas?.has("stack")).toBe(true);
    expect(runtime.stackReplicas?.get("stack")).toBeUndefined();
  });

  it("distinguishes missing or malformed replica summaries from absent services", async () => {
    mocks.services.mockResolvedValue([
      { Spec: { Name: "no-summary" } },
      { Spec: { Name: "invalid" }, ServiceStatus: { RunningTasks: -1, DesiredTasks: 1 } },
    ]);
    const { listRuntimeStates } = await import("./docker");
    const { swarmReplicas } = await listRuntimeStates();
    expect(swarmReplicas?.has("no-summary")).toBe(true);
    expect(swarmReplicas?.get("no-summary")).toBeUndefined();
    expect(swarmReplicas?.get("invalid")).toBeUndefined();
    expect(swarmReplicas?.has("absent")).toBe(false);
  });

  it("shares in-flight sweeps and reads fresh replica counts on the next poll", async () => {
    let finish!: (value: unknown[]) => void;
    mocks.services.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const { listRuntimeStates } = await import("./docker");
    const first = listRuntimeStates();
    const second = listRuntimeStates();
    expect(second).toBe(first);
    expect(mocks.containers).toHaveBeenCalledTimes(1);
    expect(mocks.services).toHaveBeenCalledTimes(1);
    finish([{ Spec: { Name: "app" }, ServiceStatus: { RunningTasks: 1, DesiredTasks: 1 } }]);
    expect((await first).swarmReplicas?.get("app")).toEqual({ running: 1, desired: 1 });
    mocks.services.mockResolvedValue([{ Spec: { Name: "app" }, ServiceStatus: { RunningTasks: 0, DesiredTasks: 0 } }]);
    expect((await listRuntimeStates()).swarmReplicas?.get("app")).toEqual({ running: 0, desired: 0 });
    expect(mocks.services).toHaveBeenCalledTimes(2);
  });

  it("aborts stalled Docker calls at the deadline and allows later refreshes", async () => {
    vi.useFakeTimers();
    mocks.services.mockImplementationOnce(() => new Promise(() => {}));
    const { listRuntimeStates } = await import("./docker");
    const pending = listRuntimeStates();
    await vi.advanceTimersByTimeAsync(12_000);
    expect((await pending).swarmReplicas).toBeUndefined();
    expect(mocks.services.mock.calls[0][0].abortSignal.aborted).toBe(true);
    expect((await listRuntimeStates()).swarmReplicas).toEqual(new Map());
    expect(mocks.services).toHaveBeenCalledTimes(2);
  });
});
