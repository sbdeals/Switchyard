import assert from "node:assert/strict";
import test from "node:test";
import Docker from "dockerode";

delete process.env.DOCKER_HOST;
delete process.env.DOCKER_CERT_PATH;
delete process.env.DOCKER_TLS_VERIFY;
delete process.env.DOCKER_PATH_PREFIX;
Object.assign(process.env, {
  DOKPLOY_URL: "http://localhost:3000",
  DOCKER_SOCKET: process.platform === "win32" ? "//./pipe/switchyard-runtime-test" : "/tmp/switchyard-runtime-test.sock",
  SWITCHYARD_MCP_DISABLE_DOCKER: "0",
});
const { readRuntimes, readRuntimeMetrics } = await import("../dist/runtime.js");
const compose = { id: "web", kind: "compose", appName: "team-app", serverId: null };
const app = { id: "api", kind: "application", appName: "team-api", serverId: null };
const stack = { id: "stack", kind: "compose", appName: "team-stack", composeType: "stack", serverId: null };
const project = "com.docker.compose.project";
const namespace = "com.docker.stack.namespace";
const swarm = "com.docker.swarm.service.name";
const swarmId = "com.docker.swarm.service.id";
const appLabels = { [swarm]: app.appName, [swarmId]: "service" };
const service = (running = 1, desired = 1, name = app.appName, owner, ID = "service") => ({
  ID, Spec: { Name: name, Labels: owner ? { [namespace]: owner } : {} },
  ServiceStatus: { RunningTasks: running, DesiredTasks: desired },
});
const row = (n, Labels = { [project]: compose.appName }, State = "running") => ({
  Id: n.toString(16).padStart(64, "0"), Labels, State, Names: ["/team-app"], Created: 1,
});
const snapshot = async (target = compose) => (await readRuntimes([target])).get(target.id);

function mockEngine(t, rows, services = []) {
  const inspected = [], sampled = [];
  const list = t.mock.method(Docker.prototype, "listContainers", async () => rows);
  const manager = t.mock.method(Docker.prototype, "listServices", async () => services);
  t.mock.method(Docker.prototype, "getContainer", (id) => {
    const item = rows.find((r) => r.Id === id);
    return {
      async inspect({ abortSignal }) {
        inspected.push(id);
        abortSignal.throwIfAborted();
        return {
          Id: id, Config: { Labels: item.Labels, Env: ["PRIVATE=never-display"] },
          State: { Running: true, Status: "running", Paused: false, Dead: false, Restarting: false,
            StartedAt: new Date(Date.now() - 70_000).toISOString(), ...item.state },
          ...item.inspect,
        };
      },
      async stats({ stream, abortSignal }) {
        sampled.push(id);
        abortSignal.throwIfAborted();
        assert.equal(stream, false);
        return {
          id, name: "PRIVATE",
          cpu_stats: { cpu_usage: { total_usage: 120 }, system_cpu_usage: 300, online_cpus: 2 },
          precpu_stats: { cpu_usage: { total_usage: 100 }, system_cpu_usage: 200 },
          memory_stats: { usage: 96, limit: 128, stats: { cache: 16 } },
          ...item.stats,
        };
      },
    };
  });
  return { inspected, sampled, list, manager };
}

test("Docker rejects inherited remote hosts, UNC pipes, paths, credentials and malformed endpoints", async (t) => {
  const original = { ...process.env };
  t.after(() => { process.env = original; });
  let sequence = 0;
  async function engine(env) {
    process.env = { ...original, ...env };
    return (await import("../dist/docker.js?endpoint=" + ++sequence)).localDocker;
  }
  for (const env of [
    { SWITCHYARD_MCP_DISABLE_DOCKER: "1" }, { DOKPLOY_URL: "http://localhost:3000/proxy" },
    { DOKPLOY_URL: "http://localhost:3000/proxy/.." }, { DOKPLOY_URL: "http://127.1:3000" },
    { DOKPLOY_URL: "http://localhost:65536" }, { DOKPLOY_URL: "http://localhost:3000?" },
    { DOKPLOY_URL: "http://user@127.0.0.1:3000" }, { DOKPLOY_URL: "https://remote.invalid" },
    { DOCKER_SOCKET: "//other/pipe/docker_engine" }, { DOCKER_SOCKET: "\\\\server\\pipe\\docker_engine" },
    { DOCKER_SOCKET: "/path/../socket" }, { DOCKER_SOCKET: "tcp://remote:2375" },
    { DOCKER_HOST: "tcp://127.0.0.1:2375", DOCKER_PATH_PREFIX: "/proxy" },
    ...["tcp://remote:2375", "tcp://127.0.0.1:2375/path", "ssh://127.0.0.1:2375", "unix://remote/path",
      "npipe:////server/pipe/docker", "tcp://127.0.0.1:2375@remote:2375", "bad host"]
      .map((DOCKER_HOST) => ({ DOCKER_HOST })),
  ]) assert.throws(await engine(env), /disabled/);
  for (const DOCKER_HOST of ["unix:///var/run/docker.sock", "npipe:////./pipe/docker_engine", "tcp://127.0.0.1:2375"]) {
    const get = await engine({ DOCKER_HOST });
    assert.ok(get() instanceof Docker);
  }
});

test("remote and invalid targets do not touch the local engine", async (t) => {
  const { list, manager } = mockEngine(t, [row(1)]);
  for (const override of [
    { serverId: "remote" }, { serverId: undefined }, { id: "../bad" }, { kind: "other" },
    { appName: "" }, { appName: "team-app/other" }, { composeType: "unknown" },
  ]) {
    const target = { ...compose, ...override };
    assert.equal((await snapshot(target)).health, "unavailable");
    assert.equal(await readRuntimeMetrics(target), null);
  }
  assert.equal(list.mock.callCount() + manager.mock.callCount(), 0);
});

test("empty, stopped and paused Compose workloads never report success or sample stats", async (t) => {
  const rows = [];
  const { inspected, manager } = mockEngine(t, rows);
  assert.equal((await snapshot()).health, "not-running");
  for (const state of ["created", "restarting", "dead", "exited", "paused"]) {
    rows.push(row(rows.length, undefined, state));
    const record = await snapshot();
    assert.equal(record.health, "not-running");
    assert.equal(record.running, 0);
    assert.equal(record.uptimeSeconds, null);
    assert.equal(await readRuntimeMetrics(compose), null);
  }
  assert.deepEqual(inspected, []);
  assert.equal(manager.mock.callCount(), 0);
});

test("Compose verifies labels, uptime since restart, health checks, and wedged siblings", async (t) => {
  const item = row(1);
  const rows = [
    item, row(2, undefined, "exited"), row(3, {}), row(4, { [project]: compose.appName + "-other" }),
    row(5, { [project]: compose.appName, [swarm]: "another" }),
    row(6, { [project]: compose.appName, "com.docker.compose.oneoff": "True" }),
    row(7, { [swarm]: compose.appName }), row(8, { [namespace]: compose.appName }),
  ];
  rows[1].Status = "Exited (0) 5 minutes ago";
  const { inspected } = mockEngine(t, rows);
  const result = await snapshot();
  assert.deepEqual(inspected, [item.Id]);
  assert.equal(result.health, "running");
  assert.equal(result.running, 1);
  assert.equal(result.total, 2);
  assert.ok(result.uptimeSeconds >= 70 && result.uptimeSeconds <= 73);
  assert.ok(Number.isFinite(Date.parse(result.observedAt)));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|team-app|never-display/);
  item.state = { Health: { Status: "starting" } };
  assert.equal((await snapshot()).health, "checking");
  item.state.StartedAt = new Date(Date.now() - 601_000).toISOString();
  assert.equal((await snapshot()).health, "degraded");
  item.state = { Health: { Status: "unhealthy" } };
  assert.equal((await snapshot()).health, "degraded");
  item.state = { Health: { Status: "healthy" }, StartedAt: "invalid" };
  rows[1].Status = "Exited (127) 5 minutes ago";
  assert.equal((await snapshot()).health, "degraded");
  rows[1].State = "restarting";
  assert.equal((await snapshot()).health, "degraded");
  assert.equal((await snapshot()).uptimeSeconds, null);
  item.state = { Paused: true };
  assert.equal((await snapshot()).health, "not-running");
});

test("Swarm ignores historical tasks and manager positives with no verified local container", async (t) => {
  const rows = [row(1, appLabels, "exited"), row(2, { ...appLabels, [swarmId]: "old" })];
  const services = [service()];
  const { sampled } = mockEngine(t, rows, services);
  assert.equal((await snapshot(app)).health, "unavailable");
  assert.equal(await readRuntimeMetrics(app), null);
  services[0] = service(0, 0);
  const scaled = await snapshot(app);
  assert.equal(scaled.health, "not-running");
  assert.equal(scaled.running, 0);
  assert.equal(scaled.desired, 0);
  services[0] = service(1, 2);
  rows.push(row(3, appLabels));
  const partial = await snapshot(app);
  assert.equal(partial.health, "degraded");
  assert.equal(partial.desired, 2);
  assert.equal(partial.running, 1);
  services[0] = service();
  assert.equal((await snapshot(app)).health, "running");
  assert.equal((await readRuntimeMetrics(app)).sampledContainers, 1);
  assert.deepEqual(sampled, [rows[2].Id]);
});

test("stack workloads match exact namespaces, member names, and service IDs", async (t) => {
  const labels = { [namespace]: stack.appName, [swarm]: "team-stack_db", [swarmId]: "db" };
  const rows = [
    row(1, labels), row(2, { ...labels, [swarm]: "team-stack-other_db" }),
    row(3, { ...labels, [namespace]: "other" }), row(4, { [project]: stack.appName }),
  ];
  const services = [
    service(1, 1, "team-stack_db", stack.appName, "db"),
    service(1, 1, "team-stack_web", stack.appName, "web"),
    service(2, 2, "team-stack-other_db", stack.appName, "other"),
  ];
  mockEngine(t, rows, services);
  const result = await snapshot(stack);
  assert.equal(result.health, "degraded");
  assert.equal(result.running, 1);
  assert.equal(result.desired, 2);
  rows.push(row(5, { ...labels, [swarm]: "team-stack_web", [swarmId]: "web" }));
  assert.equal((await snapshot(stack)).health, "running");
});

test("metrics are an aggregate of all verified running containers or unavailable", async (t) => {
  const rows = [row(1), row(2), row(3, undefined, "exited"), row(4, { [project]: "unrelated" })];
  const { sampled } = mockEngine(t, rows);
  assert.deepEqual(await readRuntimeMetrics(compose), {
    cpuPercent: 80, memUsedBytes: 160, memLimitBytes: 256, sampledContainers: 2,
  });
  assert.deepEqual(sampled, [rows[0].Id, rows[1].Id]);
  rows[0].stats = { id: rows[1].Id };
  assert.equal(await readRuntimeMetrics(compose), null);
  rows[0].stats = { memory_stats: { usage: NaN } };
  assert.equal(await readRuntimeMetrics(compose), null);
  rows[0].stats = { cpu_stats: { cpu_usage: { total_usage: NaN }, system_cpu_usage: 300 } };
  assert.equal(await readRuntimeMetrics(compose), null);
  rows[0].stats = undefined;
  rows[0].state = { Running: false };
  assert.equal(await readRuntimeMetrics(compose), null);
});

test("a single sweep isolates manager failures and unverified containers by service", async (t) => {
  const rows = [row(1), row(2, appLabels), row(3, { [project]: "broken" })];
  rows[2].inspect = { Id: row(4).Id };
  const broken = { ...compose, appName: "broken", id: "broken" };
  const { list, manager, inspected } = mockEngine(t, rows, [service()]);
  const first = await readRuntimes([compose, app, broken]);
  assert.equal(first.get(compose.id).health, "running");
  assert.equal(first.get(app.id).health, "running");
  assert.equal(first.get(broken.id).health, "unavailable");
  assert.equal(list.mock.callCount(), 1);
  assert.equal(manager.mock.callCount(), 1);
  manager.mock.mockImplementation(async () => { throw new Error("manager unavailable"); });
  inspected.length = 0;
  const next = await readRuntimes([compose, app]);
  assert.equal(next.get(compose.id).health, "running");
  assert.equal(next.get(app.id).health, "unavailable");
  assert.deepEqual(inspected, [rows[0].Id]);
});

test("ambiguous or changed identities fail closed without exposing inspect results", async (t) => {
  const item = row(1);
  const { list, sampled } = mockEngine(t, [item]);
  const ambiguous = await readRuntimes([app, { ...app, id: "other" }, compose, { ...compose, appName: "other" }]);
  for (const record of ambiguous.values()) assert.equal(record.health, "unavailable");
  assert.equal(list.mock.callCount(), 0);
  for (const inspect of [{ Id: row(2).Id }, { Config: { Labels: { [project]: "conflicting" } } }]) {
    item.inspect = inspect;
    assert.equal((await snapshot()).health, "unavailable");
    assert.equal(await readRuntimeMetrics(compose), null);
  }
  item.inspect = undefined;
  item.Id = "123bad";
  assert.equal((await snapshot()).health, "unavailable");
  assert.equal(await readRuntimeMetrics(compose), null);
  assert.deepEqual(sampled, []);
});

test("inspection and metrics budgets stop excessive fan-out", async (t) => {
  const rows = Array.from({ length: 129 }, (_, i) => row(i));
  const { inspected } = mockEngine(t, rows);
  assert.equal((await snapshot()).health, "unavailable");
  rows.length = 17;
  assert.equal(await readRuntimeMetrics(compose), null);
  assert.deepEqual(inspected, []);
});

test("Docker failure and timeouts yield unavailable, never cached positives or raw errors", async (t) => {
  const { list } = mockEngine(t, [row(1)]);
  assert.equal((await snapshot()).health, "running");
  list.mock.mockImplementation(async () => { throw new Error("server-private"); });
  const failed = await snapshot();
  assert.equal(failed.health, "unavailable");
  assert.equal(failed.running, null);
  assert.doesNotMatch(JSON.stringify(failed), /server-private/);
  assert.equal(await readRuntimeMetrics(compose), null);
  const deadlines = [];
  t.mock.method(globalThis, "setTimeout", (resolve, ms) => { deadlines.push({ resolve, ms }); });
  const signals = [];
  list.mock.mockImplementation(({ abortSignal }) => {
    signals.push(abortSignal);
    return new Promise(() => {});
  });
  const readings = Promise.all([snapshot(), readRuntimeMetrics(compose)]);
  assert.deepEqual(deadlines.map(({ ms }) => ms), [5_000, 10_000]);
  for (const deadline of deadlines) deadline.resolve();
  const [record, metrics] = await readings;
  assert.equal(record.health, "unavailable");
  assert.equal(metrics, null);
  assert.deepEqual(signals.map((signal) => signal.aborted), [true, true]);
});
