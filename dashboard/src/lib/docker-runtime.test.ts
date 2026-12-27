import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ containers: vi.fn(), services: vi.fn(), inspect: vi.fn(), update: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("dockerode", () => ({
  default: class {
    listContainers = mocks.containers;
    listServices = mocks.services;
    getContainer = () => ({ inspect: mocks.inspect });
    getService = () => ({ inspect: mocks.inspect, update: mocks.update });
  },
}));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  mocks.containers.mockResolvedValue([]);
  mocks.services.mockResolvedValue([]);
});
afterEach(() => vi.useRealTimers());

describe("copies of a service", () => {
  it("refuses malformed service names and unrelated IDs resolved by Docker", async () => {
    const { scaleService, imageAfterUpdate } = await import("./docker");
    await expect(scaleService("bad/name", 2)).rejects.toThrow("Invalid Docker service name");
    expect(await imageAfterUpdate("bad/name")).toBeUndefined();
    expect(mocks.inspect).not.toHaveBeenCalled();
    mocks.inspect.mockResolvedValue({
      Spec: { Name: "other", Mode: { Replicated: { Replicas: 1 } }, TaskTemplate: { ContainerSpec: { Image: "private" } } },
      Version: { Index: 7 }, UpdateStatus: { State: "completed" },
    });
    await scaleService("abc", 2);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(await imageAfterUpdate("abc")).toBeUndefined();
  });

  it("changes only their number, and nothing for a service that has it or runs on every server", async () => {
    const TaskTemplate = { ContainerSpec: { Image: "nginx" } };
    for (const Mode of [{ Replicated: { Replicas: 1 } }, { Replicated: { Replicas: 3 } }, { Global: {} }]) {
      mocks.inspect.mockResolvedValueOnce({ Version: { Index: 7 }, Spec: { Name: "web", TaskTemplate, Mode } });
    }
    mocks.update.mockResolvedValue({});
    const { scaleService } = await import("./docker");
    for (let i = 0; i < 3; i++) await scaleService("web", 3);
    expect(mocks.update.mock.calls).toEqual([[{ _query: { version: 7 }, _body: { Name: "web", TaskTemplate, Mode: { Replicated: { Replicas: 3 } } } }]]);
  });
});

describe("the image after an update", () => {
  const spec = (Image: string) => ({ Name: "db", TaskTemplate: { ContainerSpec: { Image } } });

  it.each([
    ["runs", [["mongo:8"], ["mongo:8", "updating"], ["mongo:8", "updating"], ["mongo:8", "completed"]], "mongo:8", 3000],
    ["rolls back", [
      ["mongo:8", "updating"], ["mongo:8", "rollback_started"], ["mongo:6", "rollback_started"],
      ["mongo:6@sha256:abc", "rollback_completed"],
    ], "mongo:6@sha256:abc", 3000],
    ["pauses during rollback", [["mongo:6", "rollback_started"], ["mongo:6", "rollback_paused"]], undefined, 1000],
    ["never finishes rolling back", [["mongo:6", "rollback_started"]], undefined, 60_000],
    ["was stopped before", [["mongo:8"]], "mongo:8", 6000],
    ["takes too long", [["mongo:8", "updating"]], undefined, 60_000],
  ] as const)("is the one that runs if a database's new version %s", async (_what, states, expected, takes) => {
    vi.useFakeTimers();
    try {
      const last = states[states.length - 1];
      const answer = ([image, State]: readonly string[]) => ({ Spec: spec(image), ...(State && { UpdateStatus: { State } }) });
      mocks.inspect.mockReset().mockResolvedValue(answer(last));
      for (const state of states.slice(0, -1)) mocks.inspect.mockResolvedValueOnce(answer(state));
      const { imageAfterUpdate } = await import("./docker");
      const from = Date.now();
      const image = imageAfterUpdate("db").then((value) => ({ value, after: Date.now() - from }));
      await vi.advanceTimersByTimeAsync(70_000);
      expect(await image).toEqual({ value: expected, after: takes });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ports of the server", () => {
  const service = (Name: string, RunningTasks: number, PublishedPort: number, Protocol = "tcp") => ({
    Spec: { Name }, ServiceStatus: { RunningTasks, DesiredTasks: 1 }, Endpoint: { Ports: [{ PublishedPort, Protocol, TargetPort: 80 }] },
  });

  it("finds another running service with the port, but not the app itself, a stopped service or another protocol", async () => {
    mocks.services.mockResolvedValue([
      { Spec: { Name: "no-ports" }, ServiceStatus: { RunningTasks: 1, DesiredTasks: 1 } },
      service("web", 1, 8080), service("stopped", 0, 9090), service("dns", 1, 5353, "udp"), service("other", 1, 7070),
    ]);
    const { findPortOwner } = await import("./docker");
    const find = (...ports: number[]) => findPortOwner("web", ports.map((publishedPort) => ({ publishedPort, protocol: "tcp" })));
    expect(await find(8080, 9090, 5353)).toBeNull();
    expect(await find(8080, 7070)).toEqual({ port: 7070, owner: "other" });
    expect(await findPortOwner("web", [{ publishedPort: 5353, protocol: "udp" }])).toEqual({ port: 5353, owner: "dns" });
  });
});

describe("current Docker runtime evidence", () => {
  it("ages warming containers from their last start, including restarts of older Compose containers", async () => {
    const Id = "a".repeat(64);
    const now = Date.now();
    const row = { Id, State: "running", Status: "Up 10s (health: starting)", Created: Math.floor(now / 1000) - 86400,
      Labels: { "com.docker.compose.project": "app" } };
    mocks.containers.mockResolvedValue([row]);
    const inspected = (ago: number) => ({ Id, State: { Running: true, StartedAt: new Date(now - ago).toISOString() } });
    mocks.inspect.mockResolvedValueOnce(inspected(10_000)).mockResolvedValueOnce(inspected(601_000)).mockRejectedValueOnce(new Error());
    const { listRuntimeStates, deriveComposeRuntime } = await import("./docker");
    const state = async () => deriveComposeRuntime((await listRuntimeStates()).compose.get("app")!).health;
    expect(await state()).toBe("checking");
    expect(await state()).toBe("degraded");
    expect(await state()).toBe("checking");
    mocks.containers.mockResolvedValue([{ ...row, Created: Math.floor(now / 1000) - 10 }]);
    expect(await state()).toBe("checking");
    expect(mocks.inspect).toHaveBeenCalledTimes(3);
  });

  it.each([[0, "running"], [1, "degraded"], [137, "degraded"]])("respects a Compose sibling's exit code %s", async (exit, health) => {
    const Labels = { "com.docker.compose.project": "app" };
    mocks.containers.mockResolvedValue([
      { State: "running", Labels },
      { State: "exited", Status: `Exited (${exit}) 1 hour ago`, Labels },
    ]);
    const { listRuntimeStates, deriveComposeRuntime } = await import("./docker");
    expect(deriveComposeRuntime((await listRuntimeStates()).compose.get("app")!).health).toBe(health);
  });

  it("never substitutes a second copy of a live stack member for an absent sibling", async () => {
    const namespace = { "com.docker.stack.namespace": "shop" };
    const api = { State: "running", Labels: { ...namespace, "com.docker.swarm.service.name": "shop_api" } };
    mocks.containers.mockResolvedValue([api, api]);
    mocks.services.mockResolvedValue(["shop_api", "shop_database"].map((Name) => ({
      Spec: { Name, Labels: namespace }, ServiceStatus: { RunningTasks: 1, DesiredTasks: 1 },
    })));
    const { listRuntimeStates, deriveSwarmRuntime } = await import("./docker");
    const states = await listRuntimeStates();
    expect(deriveSwarmRuntime(states.stack.get("shop")!, states.stackReplicas?.get("shop")))
      .toEqual({ health: "degraded", running: 1, total: 2, desired: 2 });
  });

  it("does not let one-off runs, other namespaces or replaced services supply evidence", async () => {
    const task = { "com.docker.swarm.service.name": "app", "com.docker.swarm.service.id": "current" };
    mocks.containers.mockResolvedValue([
      { State: "running", Labels: { "com.docker.compose.project": "app", "com.docker.compose.oneoff": "True" } },
      { State: "running", Labels: { ...task, "com.docker.swarm.service.id": "old" } },
      { State: "running", Labels: { ...task, "com.docker.stack.namespace": "app" } },
      { State: "running", Labels: { "com.docker.swarm.service.name": "app" } },
      { State: "exited", Labels: task },
    ]);
    mocks.services.mockResolvedValue([{ ID: "current", Spec: { Name: "app" }, ServiceStatus: { RunningTasks: 1, DesiredTasks: 1 } }]);
    const { listRuntimeStates, deriveSwarmRuntime } = await import("./docker");
    const states = await listRuntimeStates();
    expect(states.compose.size).toBe(0);
    expect(states.stack.size).toBe(0);
    expect(states.swarm.get("app")).toEqual(["exited"]);
    expect(deriveSwarmRuntime([], states.swarmReplicas?.get("app")).running).toBe(0);
  });

  it("requires local replicas and keeps old exited tasks separate from Compose startup failures", async () => {
    const { deriveComposeRuntime, deriveSwarmRuntime } = await import("./docker");
    const states = ["running", "exited", "dead"];
    expect(deriveComposeRuntime(states).health).toBe("degraded");
    expect(deriveComposeRuntime(["running", "exited"]).health).toBe("running");
    expect(deriveSwarmRuntime(states, { running: 2, desired: 2 })).toEqual({ health: "degraded", running: 1, total: 2, desired: 2 });
    expect(deriveSwarmRuntime(states, { running: 1, desired: 1 }).health).toBe("running");
  });

  it.each([
    { state: "running", status: "Up 20s (healthy)", health: "running" },
    { state: "running", status: "Up 20s (unhealthy)", health: "degraded" },
    { state: "running", status: "Up 20s (health: starting)", health: "checking" },
    { state: "exited", status: "Exited (0)", health: "not-running" },
    { state: "dead", status: "Dead", health: "not-running" },
    { state: "created", status: "Created", health: "not-running" },
    { state: "restarting", status: "Restarting", health: "not-running" },
    { state: "paused", status: "Up 20s (Paused)", health: "not-running" },
  ])("respects $status despite positive manager counts", async ({ state, status, health }) => {
    const c = { State: state, Status: status, Created: Math.floor(Date.now() / 1000) - 20 };
    mocks.containers.mockResolvedValue([
      { ...c, Labels: { "com.docker.compose.project": "app" } },
      { ...c, Labels: { "com.docker.swarm.service.name": "app", "com.docker.swarm.service.id": "current" } },
    ]);
    mocks.services.mockResolvedValue([{ ID: "current", Spec: { Name: "app" }, ServiceStatus: { RunningTasks: 1, DesiredTasks: 1 } }]);
    const { listRuntimeStates, deriveComposeRuntime, deriveSwarmRuntime } = await import("./docker");
    const states = await listRuntimeStates();
    const result = { health, running: state === "running" ? 1 : 0, total: 1 };
    expect(deriveComposeRuntime(states.compose.get("app")!)).toEqual(result);
    expect(deriveSwarmRuntime(states.swarm.get("app")!, states.swarmReplicas?.get("app"))).toEqual({ ...result, desired: 1 });
  });
});

describe("Swarm runtime replicas", () => {
  it("does not assign one container to contradictory Compose and Swarm owners", async () => {
    mocks.containers.mockResolvedValue([{ State: "running", Labels: {
      "com.docker.swarm.service.name": "one", "com.docker.compose.project": "other",
    } }]);
    const { listRuntimeStates } = await import("./docker");
    const states = await listRuntimeStates();
    expect(states.compose.size).toBe(0);
    expect(states.swarm.size).toBe(0);
  });

  it.each([
    { running: 0, desired: 0, health: "not-running" },
    { running: 0, desired: 2, health: "not-running" },
    { running: 1, desired: 2, health: "degraded" },
    { running: 2, desired: 2, health: "running" },
    { running: 3, desired: 2, health: "running" },
  ])("derives $health from $running/$desired replicas, ignoring historical local tasks", async ({ running, desired, health }) => {
    const { deriveSwarmRuntime } = await import("./docker");
    expect(deriveSwarmRuntime(["running", "running", "running", "exited", "dead"], { running, desired }))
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
    expect(runtime.stackReplicas?.get("stack")).toEqual({ running: 3, desired: 4, verified: 0 });
    expect(runtime.stackReplicas?.get("stack-other")).toEqual({ running: 5, desired: 5, verified: 0 });
    expect(runtime.compose.has("stack")).toBe(false);
    expect(runtime.stack.has("stack")).toBe(false);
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

  describe("a service whose health check has not passed yet", () => {
    // Taken from a real Swarm: such a container runs, but RunningTasks stays 0.
    // it.each builds its containers during collection. Use the same clock
    // for the later service update, even if earlier tests take several seconds.
    const now = Date.UTC(2026, 0, 1);
    beforeEach(() => { vi.useFakeTimers({ now, toFake: ["Date"] }); });
    const seconds = (ago: number) => Math.floor(now / 1000) - ago;
    const container = (created: number, Status: string, name = "app") => ({
      State: Status.startsWith("Up") ? "running" : Status.startsWith("Exited") ? "exited" : "created",
      Status, Created: seconds(created),
      Labels: { "com.docker.swarm.service.name": "stack_" + name, "com.docker.stack.namespace": "stack" },
    });
    const service = (changed: number, Name = "app", RunningTasks = 0) => ({
      Spec: { Name: "stack_" + Name, Labels: { "com.docker.stack.namespace": "stack" } }, UpdatedAt: new Date(now - changed * 1000).toISOString(),
      ServiceStatus: { RunningTasks, DesiredTasks: 1 },
    });
    async function health(containers: unknown[], services: unknown[]) {
      mocks.containers.mockResolvedValue(containers);
      mocks.services.mockResolvedValue(services);
      const { deriveSwarmRuntime, listRuntimeStates } = await import("./docker");
      const runtime = await listRuntimeStates();
      const states = runtime.stack.get("stack") ?? [];
      return [runtime.swarmReplicas?.get("stack_app"), runtime.stackReplicas?.get("stack")]
        .map((replicas) => deriveSwarmRuntime(states, replicas).health);
    }

    it.each([
      ["waits for the first result", [container(40, "Up 39 seconds (health: starting)")]],
      ["has passed and is not counted yet", [container(40, "Up 39 seconds (healthy)")]],
      ["crashed before the last deployment only", [container(40, "Up 39 seconds (health: starting)"), container(70, "Exited (1) 45 seconds ago")]],
      ["has a second container that is about to start", [container(40, "Up 39 seconds (health: starting)"), container(3, "Created")]],
    ])("is starting: %s", async (_, containers) => {
      expect(await health(containers, [service(41)])).toEqual(["checking", "checking"]);
    });

    it.each([
      ["crashed and tries again", [container(3, "Up 2 seconds (health: starting)"), container(12, "Exited (1) 8 seconds ago")]],
      ["crashed and waits for the next try", [container(3, "Created"), container(12, "Exited (1) 8 seconds ago")]],
      ["did not pass", [container(40, "Up 39 seconds (unhealthy)")]],
      ["has no health check", [container(3, "Up 2 seconds")]],
      ["has no container here", []],
    ])("is not running: %s", async (_, containers) => {
      expect(await health(containers, [service(41)])).toEqual(["not-running", "not-running"]);
    });

    it("is starting for ten minutes at most", async () => {
      expect(await health([container(590, "Up 9 minutes (health: starting)")], [service(591)])).toEqual(["checking", "checking"]);
      const Id = "c".repeat(64);
      const row = { ...container(601, "Up 10 minutes (health: starting)"), Id };
      mocks.inspect.mockResolvedValueOnce({ Id, State: { Running: true, StartedAt: new Date(now - 601_000).toISOString() } });
      expect(await health([row], [service(602)])).toEqual(["not-running", "not-running"]);
      mocks.inspect.mockRejectedValueOnce(new Error());
      expect(await health([row], [service(602)])).toEqual(["checking", "checking"]);
    });

    it("recognizes a new start after the service update even when the task was created earlier", async () => {
      const Id = "b".repeat(64);
      const row = { ...container(86400, "Up 10 seconds (health: starting)"), Id };
      mocks.inspect.mockResolvedValue({ Id, State: { Running: true, StartedAt: new Date(now - 10_000).toISOString() } });
      expect(await health([row], [service(40)])).toEqual(["checking", "checking"]);
    });

    it("does not hide that another service of the same stack crashed or runs", async () => {
      const starting = container(40, "Up 39 seconds (health: starting)");
      const services = (running: number) => [service(41), service(41, "db", running)];
      expect(await health([starting, container(40, "Up 39 seconds (health: starting)", "db")], services(0))).toEqual(["checking", "checking"]);
      expect(await health([starting, container(40, "Exited (1) 30 seconds ago", "db")], services(0))).toEqual(["checking", "not-running"]);
      expect(await health([starting, container(40, "Up 39 seconds", "db")], services(1))).toEqual(["checking", "degraded"]);
    });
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
