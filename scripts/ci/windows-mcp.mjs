// Run on the disposable Windows runner after desktop smoke has created its
// config. Test the shipped CLI directly, without the checkout's SDK or CLI.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";

const cli = process.argv[2];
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
  async function read(name) {
    const { result } = await request("tools/call", { name, arguments: {} });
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
    "get_access", "get_environment_health", "get_project_context_graph", "get_service",
    "list_deployments", "list_projects", "list_services", "manage_env",
  ]);
  assert(tools.every(tool => tool.annotations?.readOnlyHint));
  const access = await read("get_access");
  assert.equal(access.role, "viewer");
  assert.deepEqual(access.scope, scope);
  assert.deepEqual(access.serviceActions, []);
  return { read, request };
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
  const project = projects[0];
  const scope = { projectId: project?.projectId ?? randomUUID() };
  const args = ["--name", "Windows smoke", "--ttl-hours", "1", "--project=" + scope.projectId];
  if (project?.environments.length) {
    scope.environmentId = project.environments[0].environmentId;
    args.push("--environment=" + scope.environmentId);
  }
  stage = "viewer grant";
  grant = JSON.parse(run("mcp", "grant", ...args));
  assert(grant.token && grant.id);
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
  } else {
    const { result } = await bridge.request("tools/call", { name: "list_projects", arguments: {} });
    assert(result.isError && result.content[0].text.includes("unavailable in this scope"));
  }
  const denied = await bridge.request("tools/call", {
    name: "service_action", arguments: { service: randomUUID(), action: "stop" },
  });
  assert(denied.result.isError && denied.result.content[0].text.includes("service_action not found"));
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
