import assert from "node:assert/strict";
import test from "node:test";
import Docker from "dockerode";
import { ToolError } from "../dist/errors.js";

delete process.env.DOCKER_HOST;
Object.assign(process.env, {
  DOKPLOY_URL: "http://localhost:3000", SWITCHYARD_MCP_DISABLE_DOCKER: "0",
  DOCKER_SOCKET: process.platform === "win32" ? "//./pipe/switchyard-test-operations" : "/tmp/switchyard-test-operations.sock",
});
const { readDiagnostics, restartService } = await import("../dist/operations.js");

const target = { id: "api", appName: "team-web", kind: "compose", composeType: "docker-compose", serverId: null };
const owner = { "com.docker.compose.project": target.appName, "com.docker.compose.service": "web" };
const permit = async () => true;
const row = (n, Labels = owner, State = "running") => ({
  Id: n.toString(16).padStart(64, "0"), Labels, State, Names: ["/team-web"],
});

function fakeDocker(t, rows, hooks = {}) {
  const calls = [];
  t.mock.method(Docker.prototype, "listContainers", async ({ all, abortSignal }) => {
    assert.ok(abortSignal instanceof AbortSignal);
    calls.push(all ? "list all" : "list running");
    return rows;
  });
  t.mock.method(Docker.prototype, "listServices", async () => {
    calls.push("list services");
    return hooks.services ?? [];
  });
  t.mock.method(Docker.prototype, "getContainer", (id) => {
    const item = rows.find((entry) => entry.Id === id);
    const number = Number.parseInt(id, 16);
    return {
      async inspect({ abortSignal }) {
        calls.push("inspect " + number);
        const info = {
          Id: item.Id, Name: "private", Config: { Env: ["KEY=private"], Labels: item.Labels },
          RestartCount: 3, State: {
            Status: item.State, Running: item.State === "running", Paused: false, Dead: false, Restarting: false,
            OOMKilled: false, ExitCode: 0, Error: "private", Health: { Status: "healthy", Log: [{ Output: "private" }] },
          },
        };
        await hooks.inspect?.(info, number, abortSignal);
        return info;
      },
      async restart(options) {
        calls.push("restart " + number);
        assert.equal(options.t, 10);
        assert.equal(options.abortSignal.aborted, false);
        await hooks.restart?.(number);
      },
    };
  });
  return calls;
}

test("restart limits writes to running exact-label matches and checks access for each", async (t) => {
  const calls = fakeDocker(t, [
    row(1), row(2, {}), row(3, { "com.docker.compose.project": "team-web-extra" }),
    row(4, { ...owner, "com.docker.swarm.service.name": "other" }),
    row(5, { "com.docker.swarm.service.name": "team-web" }),
    row(6, owner, "exited"), row(7, owner, "paused"), row(8, owner, "restarting"), row(9),
    row(10, { ...owner, "com.docker.compose.oneoff": "True" }),
  ]);
  const result = await restartService(target, async () => {
    calls.push("scope");
    return true;
  }, () => {
    calls.push("grant");
    return true;
  });
  assert.deepEqual(result, { restarted: 2 });
  assert.deepEqual(calls, [
    "list running", "scope", "inspect 1", "grant", "restart 1", "scope", "inspect 9", "grant", "restart 9",
  ]);
});

test("diagnostics expose only controlled fields, include exit evidence and filter unrelated containers", async (t) => {
  const calls = fakeDocker(t, [row(1), row(2, owner, "exited"), row(3), row(4, {})], {
    inspect(info, n) {
      if (n === 2) Object.assign(info.State, { ExitCode: 137, Health: undefined, OOMKilled: true });
      if (n === 3) {
        Object.assign(info.State, { Status: "private", Health: { Status: "private" }, OOMKilled: "private" });
        info.RestartCount = -1;
      }
    },
  });
  assert.deepEqual(await readDiagnostics(target), {
    containers: [
      { state: "running", health: "healthy", exitCode: null, restarts: 3, oomKilled: false },
      { state: "exited", health: "none", exitCode: 137, restarts: 3, oomKilled: true },
      { state: "unknown", health: "unknown", exitCode: null, restarts: null, oomKilled: null },
    ],
    truncated: false,
  });
  assert.deepEqual(calls, ["list all", "inspect 1", "inspect 2", "inspect 3"]);
});

test("unverified or remote targets cannot touch Docker", async (t) => {
  const calls = fakeDocker(t, [row(1)]);
  for (const overrides of [{ serverId: "remote" }, { serverId: undefined }, { appName: "" }]) {
    const invalid = { ...target, ...overrides };
    await assert.rejects(readDiagnostics(invalid), /Cannot verify/);
    await assert.rejects(restartService(invalid, permit), /confirmed 0/);
  }
  assert.deepEqual(calls, []);
});

test("Docker disabled during inspection blocks a pending write and further reads", async (t) => {
  t.after(() => { process.env.SWITCHYARD_MCP_DISABLE_DOCKER = "0"; });
  const calls = fakeDocker(t, [row(1)], { inspect() { process.env.SWITCHYARD_MCP_DISABLE_DOCKER = "1"; } });
  await assert.rejects(restartService(target, permit), /confirmed 0/);
  await assert.rejects(readDiagnostics(target), /Cannot verify/);
  assert.deepEqual(calls, ["list running", "inspect 1"]);
});

test("application and stack operations reject stale tasks and require the current Swarm owner", async (t) => {
  const app = { "com.docker.swarm.service.name": "team-web", "com.docker.swarm.service.id": "current" };
  const stack = {
    "com.docker.stack.namespace": "team-web", "com.docker.swarm.service.name": "team-web_db",
    "com.docker.swarm.service.id": "database",
  };
  const hooks = {
    services: [
      { ID: "current", Spec: { Name: "team-web" } },
      { ID: "database", Spec: { Name: "team-web_db", Labels: { "com.docker.stack.namespace": "team-web" } } },
    ],
  };
  const calls = fakeDocker(t, [
    row(1), row(2, app), row(3, { ...app, "com.docker.swarm.service.id": "stale" }),
    row(4, stack), row(5, { ...stack, "com.docker.swarm.service.name": "team-web-other_db" }),
    row(6, { ...stack, "com.docker.swarm.service.id": "stale" }),
  ], hooks);
  const application = { ...target, kind: "application", composeType: undefined };
  assert.equal((await readDiagnostics(application)).containers.length, 1);
  await restartService(application, permit);
  await restartService({ ...target, composeType: "stack" }, permit);
  assert.deepEqual(calls, [
    "list all", "list services", "inspect 2",
    "list running", "list services", "list services", "inspect 2", "restart 2",
    "list running", "list services", "list services", "inspect 4", "restart 4",
  ]);
  hooks.inspect = (info) => { info.Config.Labels = { ...app, "com.docker.swarm.service.id": "changed" }; };
  await assert.rejects(restartService(application, permit), /confirmed 0/);
  delete hooks.inspect;
  await assert.rejects(restartService(application, async () => {
    hooks.services = [];
    return true;
  }), /confirmed 0/);
  await assert.rejects(restartService(application, permit), /No verified running/);
  assert.equal(calls.filter((call) => call.startsWith("restart")).length, 2);
});

test("empty, stopped, malformed, duplicate and oversized restart sets issue no writes", async (t) => {
  const rows = [];
  const calls = fakeDocker(t, rows);
  assert.deepEqual(await readDiagnostics(target), { containers: [], truncated: false });
  await assert.rejects(restartService(target, permit), /No verified running/);
  rows.push(row(1, owner, "exited"));
  await assert.rejects(restartService(target, permit), /No verified running/);
  rows.push({ ...row(2), Id: "abcd" });
  await assert.rejects(restartService(target, permit), /confirmed 0/);
  rows.splice(0, rows.length, row(1), row(1));
  await assert.rejects(restartService(target, permit), /confirmed 0/);
  rows.splice(0, rows.length, ...Array.from({ length: 17 }, (_, i) => row(i)));
  await assert.rejects(restartService(target, permit), /Too many/);
  assert.ok(calls.every((call) => call.startsWith("list")));
  const result = await readDiagnostics(target);
  assert.equal(result.truncated, true);
  assert.equal(result.containers.length, 16);
  assert.equal(calls.filter((call) => call.startsWith("inspect")).length, 16);
});

test("inspection must confirm ID, owner, and a still-running container before restart", async (t) => {
  const hooks = {};
  const calls = fakeDocker(t, [row(1)], hooks);
  for (const change of [
    (info) => { info.Id = row(2).Id; },
    (info) => { info.Config.Labels = { ...owner, "com.docker.stack.namespace": "other" }; },
    (info) => { info.Config.Labels = { ...owner, "com.docker.compose.service": "other" }; },
  ]) {
    hooks.inspect = change;
    await assert.rejects(readDiagnostics(target), /Cannot verify/);
    await assert.rejects(restartService(target, permit), /confirmed 0/);
  }
  for (const state of [
    { Status: "exited" }, { Running: false }, { Dead: true }, { Paused: true }, { Restarting: true }, { Running: undefined },
  ]) {
    hooks.inspect = (info) => { Object.assign(info.State, state); };
    assert.notEqual((await readDiagnostics(target)).containers[0].state, "running");
    await assert.rejects(restartService(target, permit), /confirmed 0/);
  }
  assert.ok(!calls.some((call) => call.startsWith("restart")));
});

test("a revoked grant during inspection prevents dispatch and authorization errors are sanitized", async (t) => {
  let active = true;
  const calls = fakeDocker(t, [row(1)], { inspect() { active = false; } });
  await assert.rejects(restartService(target, permit, () => active), /confirmed 0/);
  await assert.rejects(restartService(target, async () => { throw new ToolError("private"); }), /confirmed 0/);
  assert.deepEqual(calls, ["list running", "inspect 1", "list running"]);
});

test("scope loss or a failed POST stops the sequence and reports only confirmed restarts", async (t) => {
  const calls = fakeDocker(t, [row(1), row(2), row(3)], {
    restart(n) { if (n === 2) throw new Error("private"); },
  });
  let checks = 0;
  await assert.rejects(restartService(target, async () => ++checks === 1), /confirmed 1 restart/);
  assert.deepEqual(calls, ["list running", "inspect 1", "restart 1"]);
  calls.length = 0;
  await assert.rejects(restartService(target, permit), (error) => {
    assert.match(error.message, /confirmed 1 restart/);
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
  assert.deepEqual(calls, ["list running", "inspect 1", "restart 1", "inspect 2", "restart 2"]);
});

test("overlapping restarts are rejected and a late inspection after timeout cannot dispatch", async (t) => {
  let timeout, finish, inspecting;
  const entered = new Promise((resolve) => { inspecting = resolve; });
  const paused = new Promise((resolve) => { finish = resolve; });
  const calls = fakeDocker(t, [row(1)], { inspect(info, n, signal) { inspecting(signal); return paused; } });
  t.mock.method(globalThis, "setTimeout", (fn) => { timeout = fn; return { unref() { return this; } }; });
  const pending = restartService(target, permit);
  const signal = await entered;
  await assert.rejects(restartService(target, permit), /already in progress/);
  timeout();
  await assert.rejects(pending, /confirmed 0/);
  assert.equal(signal.aborted, true);
  finish();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["list running", "inspect 1"]);
});
