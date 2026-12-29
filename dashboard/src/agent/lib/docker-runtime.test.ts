import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { taskOf } from "./pretend-task";

const mocks = vi.hoisted(() => ({ containers: vi.fn(), services: vi.fn(), inspect: vi.fn(), update: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("dockerode", () => ({
  default: class {
    listContainers = mocks.containers;
    listServices = mocks.services;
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

describe("the parts of a compose app", () => {
  it("run also while they are frozen for a copy, but not once they have ended", async () => {
    const { deriveComposeRuntime } = await import("./docker");
    expect(deriveComposeRuntime(["paused", "paused"])).toEqual({ health: "running", running: 2, total: 2 });
    expect(deriveComposeRuntime(["exited"])).toEqual({ health: "not-running", running: 0, total: 1 });
    expect(deriveComposeRuntime(["restarting", "exited"])).toEqual({ health: "not-running", running: 0, total: 2, restarting: true });
  });

  it("are missing when they ended with an error or never started, but not when they did their work", async () => {
    const part = (name: string, State: string, Status: string, more = {}) => ({
      State, Status, Names: [`/shop-${name}-1`], Labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": name, ...more },
    });
    const { deriveComposeRuntime, listRuntimeStates } = await import("./docker");
    const runtime = async (...parts: unknown[]) => {
      mocks.containers.mockResolvedValue([part("web", "running", "Up 2 hours"), ...parts]);
      const { compose, missing } = await listRuntimeStates();
      return [deriveComposeRuntime(compose.get("shop")!), missing.get("shop")];
    };
    expect(await runtime(part("migrate", "exited", "Exited (0) 2 hours ago"))).toEqual([{ health: "running", running: 1, total: 1 }, undefined]);
    // Somebody ran a command of it once, by hand.
    expect(await runtime(part("web", "exited", "Exited (1) 2 hours ago", { "com.docker.compose.oneoff": "True" }))).toEqual([{ health: "running", running: 1, total: 1 }, undefined]);
    expect(await runtime(part("worker", "exited", "Exited (1) 3 minutes ago"), part("cron", "created", "Created"), part("migrate", "exited", "Exited (0) 2 hours ago")))
      .toEqual([{ health: "degraded", running: 1, total: 3 }, ["worker", "cron"]]);
    // It is asked to run for ever, but ends every time as if its work was done.
    expect(await runtime(part("job", "restarting", "Restarting (0) 3 seconds ago"))).toEqual([{ health: "degraded", running: 1, total: 2 }, undefined]);
  });
});

describe("copies of a service", () => {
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
  const spec = (Image: string) => ({ TaskTemplate: { ContainerSpec: { Image } } });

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
      { State: "exited", ...taskOf("old-app") },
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
      { State: "exited", ...taskOf("stack_api", { "com.docker.stack.namespace": "stack" }) },
      { State: "running", ...taskOf("stack-other_api", { "com.docker.stack.namespace": "stack-other" }) },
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

  it("doesn't miss a helper of a stack that did its work and may stay off", async () => {
    const [stack, seconds] = [{ "com.docker.stack.namespace": "shop" }, Math.floor(Date.now() / 1000)];
    const part = (name: string, RunningTasks: number, Condition?: string) => ({
      Spec: { Name: `shop_${name}`, Labels: stack, TaskTemplate: Condition && { RestartPolicy: { Condition } } }, ServiceStatus: { RunningTasks, DesiredTasks: 1 },
    });
    const ended = (name: string, code: number, ago: number) => ({ State: "exited", Status: `Exited (${code}) ${ago} seconds ago`, Created: seconds - ago, ...taskOf(`shop_${name}`, stack) });
    const { listRuntimeStates } = await import("./docker");
    const runtime = async (containers: unknown[], ...services: unknown[]) => {
      mocks.containers.mockResolvedValue(containers);
      mocks.services.mockResolvedValue(services);
      const { stackReplicas, missing } = await listRuntimeStates();
      return [stackReplicas?.get("shop"), missing.get("shop")];
    };
    const [web, migrate, once] = [part("web", 1), part("migrate", 0, "on-failure"), part("once", 0, "none")];
    expect(await runtime([ended("migrate", 0, 40), ended("migrate", 1, 50), ended("once", 0, 40)], web, migrate, once)).toEqual([{ running: 1, desired: 1 }, undefined]);
    expect(await runtime([ended("migrate", 1, 40), ended("migrate", 0, 50), ended("once", 0, 40)], web, migrate, once)).toEqual([{ running: 1, desired: 2 }, ["migrate"]]);
    // This one should always run. Its image is missing, so it has no container.
    expect(await runtime([ended("worker", 0, 40)], web, part("worker", 0), part("cron", 0, "any"))).toEqual([{ running: 1, desired: 3 }, ["worker", "cron"]]);
    // With nothing else beside it, the whole app has ended.
    expect(await runtime([ended("once", 0, 40)], once)).toEqual([{ running: 0, desired: 1 }, undefined]);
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
    // One clock for all: the lists below are made when this file is loaded, a while before they are used.
    const now = Date.now();
    const seconds = (ago: number) => Math.floor(now / 1000) - ago;
    const container = (created: number, Status: string, name = "app") => ({
      State: Status.startsWith("Up") ? "running" : Status.startsWith("Exited") ? "exited" : "created",
      Status, Created: seconds(created),
      ...taskOf(name, { "com.docker.stack.namespace": "stack" }),
    });
    const service = (changed: number, Name = "app", RunningTasks = 0) => ({
      Spec: { Name, Labels: { "com.docker.stack.namespace": "stack" } }, UpdatedAt: new Date(now - changed * 1000).toISOString(),
      ServiceStatus: { RunningTasks, DesiredTasks: 1 },
    });
    async function health(containers: unknown[], services: unknown[]) {
      mocks.containers.mockResolvedValue(containers);
      mocks.services.mockResolvedValue(services);
      const { deriveSwarmRuntime, listRuntimeStates } = await import("./docker");
      const runtime = await listRuntimeStates();
      return [runtime.swarmReplicas?.get("app"), runtime.stackReplicas?.get("stack")]
        .map((replicas) => deriveSwarmRuntime([], replicas).health);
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
      expect(await health([container(601, "Up 10 minutes (health: starting)")], [service(602)])).toEqual(["not-running", "not-running"]);
    });

    it("does not hide that another service of the same stack crashed or runs", async () => {
      const starting = container(40, "Up 39 seconds (health: starting)");
      const services = (running: number) => [service(41), service(41, "db", running)];
      expect(await health([starting, container(40, "Up 39 seconds (health: starting)", "db")], services(0))).toEqual(["checking", "checking"]);
      expect(await health([starting, container(40, "Exited (1) 30 seconds ago", "db")], services(0))).toEqual(["checking", "not-running"]);
      expect(await health([starting, container(40, "Up 39 seconds", "db")], services(1))).toEqual(["checking", "degraded"]);
    });
  });

  it("asks for the containers of a service only if it is short of one, because every container costs Docker time", async () => {
    const service = (Name: string, RunningTasks: number, DesiredTasks = 1) => ({ Spec: { Name }, ServiceStatus: { RunningTasks, DesiredTasks } });
    const { listRuntimeStates } = await import("./docker");
    const asked = async () => {
      mocks.containers.mockClear();
      await listRuntimeStates();
      return mocks.containers.mock.calls.map(([{ all, filters }]) => all && filters);
    };
    const [parts, tasks] = [{ label: ["com.docker.compose.project"] }, { label: ["com.docker.swarm.service.name"] }];
    mocks.services.mockResolvedValue([service("web", 1), service("off", 0, 0)]);
    expect(await asked()).toEqual([parts]);
    mocks.services.mockResolvedValue([service("web", 1), service("my.db", 0), service("api", 1, 2)]);
    expect(await asked()).toEqual([parts, { ...tasks, name: ["^/my\\.db\\.", "^/api\\."] }]);
    mocks.services.mockRejectedValue(new Error("not a swarm manager"));
    expect(await asked()).toEqual([parts, tasks]);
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
