// Run on the disposable Windows runner after desktop smoke has created its
// config. Test the shipped CLI directly, without the checkout's SDK or CLI.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const cli = process.argv[2];
const expected = process.argv[3];
const version = JSON.parse(readFileSync(new URL("../../cli/package.json", import.meta.url))).version;
const children = [];
let stage = "CLI version";
let grant;

function run(...args) {
  return execFileSync(process.execPath, [cli, ...args], {
    encoding: "utf8", timeout: 30_000, windowsHide: true, stdio: "pipe",
  }).trim();
}

function start(args, env = process.env) {
  const child = spawn(process.execPath, [cli, "mcp", ...args], { env, timeout: 120_000, windowsHide: true });
  children.push(child);
  return child;
}

async function viewer(scope, token) {
  const child = token
    ? start(["connect", "--url", "http://127.0.0.1:3741/mcp"], {
        SystemRoot: process.env.SystemRoot, SWITCHYARD_MCP_TOKEN: token,
      })
    : start(["serve", "--read-only"]);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  async function request(method, params = {}) {
    stage = (token ? "bridge " : "local ") + (params.name ?? method);
    send({ method, params, id: ++id });
    const reply = JSON.parse((await lines.next()).value);
    assert.equal(reply.jsonrpc, "2.0");
    assert.equal(reply.id, id);
    return reply;
  }
  async function read(name, args = {}) {
    const { result } = await request("tools/call", { name, arguments: args });
    assert(!result.isError);
    return JSON.parse(result.content[0].text);
  }
  const { result } = await request("initialize", {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "windows-smoke", version },
  });
  assert.equal(result.protocolVersion, "2025-11-25");
  assert.equal(result.serverInfo.name, "switchyard");
  assert.equal(result.serverInfo.version, version);
  send({ method: "notifications/initialized" });
  const { tools } = (await request("tools/list")).result;
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    "get_access", "get_environment_health", "get_project_context_graph", "get_runtime", "get_service",
    "list_deployments", "list_projects", "list_services", "manage_env",
  ]);
  assert(tools.every(tool => tool.annotations?.readOnlyHint));
  const access = await read("get_access");
  assert.equal(access.role, "viewer");
  assert.deepEqual(access.scope, scope);
  assert.deepEqual(access.serviceActions, []);
  return { read, request };
}

// Check both the installed stdio server and the restricted HTTP bridge against
// the same Swarm service. Allow the engine time to publish the latest task.
async function checkRuntime({ read }, { id, projectId, environmentId }) {
  const target = { service: id };
  const scope = { projectId, environmentId };
  const deadline = Date.now() + 30_000;
  let runtime = await read("get_runtime", target);
  while (runtime.health !== expected && Date.now() < deadline) {
    await sleep(1_000);
    runtime = await read("get_runtime", target);
  }
  assert.equal(runtime.serviceId, id);
  assert.equal(runtime.projectId, projectId);
  assert.equal(runtime.environmentId, environmentId);
  assert.equal(runtime.health, expected);
  assert.equal(runtime.running, expected === "running" ? 1 : 0);
  if (expected === "running") {
    assert(Number.isFinite(runtime.uptimeSeconds) && runtime.uptimeSeconds >= 0);
    assert.equal(runtime.metrics.sampledContainers, 1);
    assert(Number.isFinite(runtime.metrics.cpuPercent));
    assert(runtime.metrics.memUsedBytes > 0);
  } else {
    assert.equal(runtime.metrics, null);
    assert.equal(runtime.uptimeSeconds, null);
  }
  const service = await read("get_service", target);
  assert.equal(service.runtimeHealth, expected);
  const listed = (await read("list_services")).find(s => s.id === id);
  assert.equal(listed.status, service.status);
  const graph = await read("get_project_context_graph", scope);
  const node = graph.services.find(s => s.serviceId === id);
  assert.equal(node.health, expected);
  assert.equal(node.status, service.status);
  const health = await read("get_environment_health", scope);
  assert.equal(health.services.find(s => s.serviceId === id).status, service.status);
  if (expected === "not-running") {
    assert.equal(service.status, "not-running");
    assert.equal(health.counts.done, 0);
    const history = await read("list_deployments", target);
    assert(history.deployments.every(d => d.status !== "done"));
  }
}

try {
  assert(isAbsolute(cli) && process.env.SWITCHYARD_CONFIG);
  assert.equal(run("--version"), version);
  const local = await viewer("configured-account");
  const projects = await local.read("list_projects");
  const services = await local.read("list_services");
  assert(Array.isArray(projects) && Array.isArray(services));
  console.log(`Switchyard ${version} MCP viewer found ${projects.length} projects and ${services.length} services.`);

  // A clean install may have no projects. Test the denial path in that case
  // without creating any resources or sending a lifecycle action to Dokploy.
  let fixture;
  if (expected !== undefined) {
    assert(["running", "not-running"].includes(expected));
    fixture = services.find(s => s.kind === "application" && s.name === "node-app");
    assert(fixture);
    await checkRuntime(local, fixture);
  }
  const project = fixture ? projects.find(p => p.projectId === fixture.projectId) : projects[0];
  const scope = { projectId: project?.projectId ?? randomUUID() };
  const args = ["--name", "Windows smoke", "--ttl-hours", "1", "--project=" + scope.projectId];
  if (project?.environments.length) {
    scope.environmentId = fixture?.environmentId ?? project.environments[0].environmentId;
    args.push("--environment=" + scope.environmentId);
  }
  stage = "viewer grant";
  grant = JSON.parse(run("mcp", "grant", ...args));
  assert(grant.token && grant.id);
  assert.equal(grant.runtime, true);
  stage = "gateway startup";
  const gateway = start(["gateway"]);
  const logs = createInterface({ input: gateway.stderr })[Symbol.asyncIterator]();
  assert.match((await logs.next()).value, /ready at http:\/\/127\.0\.0\.1:3741\/mcp/);
  const bridge = await viewer(scope, grant.token);
  if (project) {
    const visible = await bridge.read("list_projects");
    assert.deepEqual(visible.map(p => p.projectId), [scope.projectId]);
    if (scope.environmentId) assert.deepEqual(visible[0].environments.map(e => e.environmentId), [scope.environmentId]);
    const allowed = services.filter(s => s.projectId === scope.projectId &&
      (!scope.environmentId || s.environmentId === scope.environmentId));
    assert.deepEqual((await bridge.read("list_services")).map(s => s.id).sort(), allowed.map(s => s.id).sort());
    if (fixture) {
      await checkRuntime(bridge, fixture);
      console.log(`Installed and scoped MCP runtime checks passed with node-app ${expected}.`);
    }
  } else {
    assert(!fixture);
    const { result } = await bridge.request("tools/call", { name: "list_projects", arguments: {} });
    assert(result.isError && result.content[0].text.includes("unavailable in this scope"));
  }
  for (const [name, args] of [
    ["service_action", { service: randomUUID(), action: "restart" }],
    ["service_action", { service: randomUUID(), action: "stop" }],
    ["get_service_diagnostics", { service: randomUUID() }],
  ]) {
    const denied = await bridge.request("tools/call", { name, arguments: args });
    assert(denied.result.isError && denied.result.content[0].text.includes(name + " not found"));
  }
  stage = "revoke";
  run("mcp", "revoke", "--id", grant.id);
  grant = undefined;
  const { error } = await bridge.request("tools/list");
  assert.equal(error.code, -32000);
  assert.match(error.message, /access denied/i);
  console.log("Scoped viewer, blocked write and revocation on the same bridge passed.");
} catch {
  // Subprocess errors, parser errors and assertion diffs can include secrets.
  console.error("Windows MCP smoke failed during " + stage);
  process.exitCode = 1;
} finally {
  for (const child of children) child.kill();
  if (grant?.id) {
    try { run("mcp", "revoke", "--id", grant.id); }
    catch { console.error("Could not revoke the temporary smoke grant."); process.exitCode = 1; }
  }
}
