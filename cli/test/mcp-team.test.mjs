import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const run = promisify(execFile);
const canary = /private-fixture|sy_mcp_[\w-]{43}|tokenHash|authorization: bearer/i;

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

// Same display names everywhere. Neither collaborator should even cause the
// gateway to fetch details in the hidden project or production environment.
function workspace() {
  const calls = [];
  const beforeDetail = [];
  const environment = (environmentId) => ({
    environmentId, name: "Default", env: "SITE=private-fixture-env",
    applications: [{ applicationId: `app-${environmentId}` }],
  });
  const projects = [
    { projectId: "blue", name: "Blue", environments: [environment("dev")] },
    { projectId: "green", name: "Green", environments: [environment("stage"), environment("hidden-prod")] },
    { projectId: "hidden", name: "Hidden", environments: [environment("hidden-dev")] },
  ];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname;
    calls.push({ path, method: req.method, body: raw && JSON.parse(raw), url: req.url, auth: req.headers.authorization });
    res.setHeader("content-type", "application/json");
    if (path === "/api/auth/sign-in/email") {
      res.setHeader("set-cookie", "session=private-fixture-session");
      res.end("{}");
    } else if (req.headers.cookie !== "session=private-fixture-session") {
      res.writeHead(401).end("{}");
    } else if (path === "/api/project.all") {
      res.end(JSON.stringify(projects));
    } else if (path === "/api/application.one") {
      await beforeDetail.shift()?.();
      const applicationId = url.searchParams.get("applicationId");
      res.end(JSON.stringify({
        applicationId, environmentId: applicationId.slice(4), name: "worker", appName: `worker-${applicationId}`,
        serverId: null, applicationStatus: "done", env: "API_KEY=private-fixture-value",
        deployments: [{ status: "done", createdAt: "2026-11-15T00:00:00Z", title: "private-fixture-title" }],
      }));
    } else if (path === "/api/application.start" || path === "/api/application.stop") {
      res.end(JSON.stringify({ internal: "private-fixture-internal" }));
    } else {
      res.writeHead(400).end(JSON.stringify({ error: "private-fixture-error" }));
    }
  });
  return { calls, server, beforeDetail };
}

test("two agents share a bundled gateway with isolated tools, data, actions and live revocation", { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "switchyard team "));
  const config = join(dir, "config.json");
  const { server, calls, beforeDetail } = workspace();
  const clients = [];
  let diagnostics = "";
  let gateway;
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    if (gateway?.pid && gateway.exitCode === null && gateway.signalCode === null) {
      const closed = once(gateway, "close");
      gateway.kill();
      await closed;
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    assert.doesNotMatch(diagnostics, canary);
  });
  const dokployUrl = `http://127.0.0.1:${await listen(server)}`;
  writeFileSync(config, JSON.stringify({ dokployUrl, adminEmail: "test@example.invalid", adminPassword: "private-fixture-password" }));
  const options = {
    cwd: dir, windowsHide: true,
    env: { ...getDefaultEnvironment(), SWITCHYARD_CONFIG: config, SWITCHYARD_MCP_DISABLE_DOCKER: "1" },
  };
  async function owner(...args) {
    const { stdout, stderr } = await run(process.execPath, [cli, "mcp", ...args], options);
    diagnostics += stderr;
    return stdout;
  }

  const viewer = JSON.parse(await owner("grant", "--name", "Observer", "--project", "blue"));
  const operator = JSON.parse(await owner("grant", "--name", "On call", "--project", "green", "--environment", "stage", "--role", "operator"));
  assert.equal(viewer.runtime, true);
  assert.equal(operator.runtime, true);
  const grants = await owner("grants");
  assert.doesNotMatch(grants, canary);
  assert.ok(JSON.parse(grants).every(g => g.runtime === true));
  assert.deepEqual(JSON.parse(grants).map((g) => g.id).sort(), [viewer.id, operator.id].sort());

  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  gateway = spawn(process.execPath, [cli, "mcp", "gateway", "--port", String(port)], options);
  gateway.stdout.on("data", (chunk) => { diagnostics += chunk; });
  await new Promise((resolve, reject) => {
    gateway.once("error", reject);
    gateway.once("exit", () => reject(new Error(`Gateway exited before startup: ${diagnostics}`)));
    gateway.stderr.on("data", (chunk) => {
      diagnostics += chunk;
      if (/\bready\b/i.test(diagnostics)) resolve();
    });
  });

  // Give each bridge a deliberately unreadable owner config. A delegate must
  // only need its own token, even if the host has stale local settings.
  const invalid = join(dir, "invalid.json");
  writeFileSync(invalid, "{");
  async function connect(grant) {
    const transport = new StdioClientTransport({
      command: process.execPath, args: [cli, "mcp", "connect", "--url", `http://127.0.0.1:${port}/mcp`],
      env: { SWITCHYARD_CONFIG: invalid, SWITCHYARD_MCP_TOKEN: grant.token }, cwd: dir, stderr: "pipe",
    });
    transport.stderr.on("data", (chunk) => { diagnostics += chunk; });
    const client = new Client({ name: "cli-integration-test", version: "1.0" });
    clients.push(client);
    await client.connect(transport);
    const listing = await client.listTools();
    assert.doesNotMatch(JSON.stringify(listing), canary);
    const expected = ["get_access", "get_environment_health", "get_project_context_graph", "get_runtime", "get_service",
      "list_deployments", "list_projects", "list_services", "manage_env"];
    if (grant.role === "operator") expected.push("get_service_diagnostics", "service_action");
    assert.deepEqual(listing.tools.map((tool) => tool.name).sort(), expected.sort());
    assert.ok(listing.tools.every((tool) => tool.inputSchema.additionalProperties === false));
    return async (name, args = {}, denied = false, options) => {
      const result = await client.callTool({ name, arguments: args }, undefined, options);
      const payload = JSON.stringify(result);
      assert.doesNotMatch(payload, canary);
      assert.equal(!!result.isError, denied, `${name}: ${payload}`);
      if (!denied) {
        assert.doesNotMatch(payload, grant.role === "viewer" ? /hidden|green|app-stage/i : /hidden|blue|app-dev/i);
        return JSON.parse(result.content[0].text);
      }
    };
  }
  const [read, operate] = await Promise.all([connect(viewer), connect(operator)]);
  assert.deepEqual(await read("get_access"), {
    role: "viewer", scope: { projectId: "blue" }, serviceActions: [], expiresAt: viewer.expiresAt,
  });
  assert.deepEqual(await operate("get_access"), {
    role: "operator", scope: { projectId: "green", environmentId: "stage" },
    serviceActions: ["start", "stop", "restart"], expiresAt: operator.expiresAt,
  });
  assert.equal(calls.length, 0);

  // Interleave identical requests (including their JSON-RPC IDs) so a shared
  // session, cached scope or mutable per-process role would be observable.
  await Promise.all([[read, "blue", "dev"], [operate, "green", "stage"]].map(async ([call, projectId, environmentId]) => {
    const service = `app-${environmentId}`;
    const scope = { projectId, environmentId };
    const projects = await call("list_projects");
    assert.deepEqual(projects.map((p) => p.projectId), [projectId]);
    assert.deepEqual(projects[0].environments.map((e) => e.environmentId), [environmentId]);
    // This gateway explicitly disables Docker. No surface may claim success
    // based only on a historical "done" or infer that the service is down.
    const services = await call("list_services");
    assert.deepEqual(services.map((s) => [s.id, s.status]), [[service, "unknown"]]);
    assert.deepEqual((await call("manage_env", { service, mode: "read" })).keys, ["API_KEY"]);
    const snapshot = await call("get_runtime", { service });
    assert.equal(snapshot.projectId, projectId);
    assert.equal(snapshot.environmentId, environmentId);
    assert.equal(snapshot.serviceId, service);
    assert.equal(snapshot.health, "unavailable");
    for (const key of ["running", "total", "desired", "uptimeSeconds", "metrics"]) assert.equal(snapshot[key], null, key);
    const graph = await call("get_project_context_graph", scope);
    assert.deepEqual(graph.scope, scope);
    assert.deepEqual(graph.services.map((s) => [s.serviceId, s.status, s.health]), [[service, "unknown", "unavailable"]]);
    assert.deepEqual(graph.logs, []);
    const detail = await call("get_service", { service });
    assert.equal(detail.serviceId, service);
    assert.equal(detail.status, "unknown");
    assert.equal(detail.runtimeHealth, "unavailable");
    assert.equal((await call("list_deployments", { service })).deployments[0].status, "completed");
    const health = await call("get_environment_health", scope);
    assert.equal(health.counts.done, 0);
    assert.deepEqual(health.services.map((s) => [s.serviceId, s.status]), [[service, "unknown"]]);
  }));

  const writes = () => calls.filter(({ method, path }) => method === "POST" && path !== "/api/auth/sign-in/email")
    .map(({ path, body }) => [path, body]);
  await read("service_action", { service: "app-dev", action: "stop" }, true);
  await read("service_action", { service: "app-dev", action: "restart" }, true);
  await read("get_service_diagnostics", { service: "app-dev" }, true);
  await read("get_runtime", { service: "app-stage" }, true);
  await read("get_runtime", { service: "worker" }, true);
  await read("get_service", { service: "app-stage" }, true);
  await read("get_environment_health", { projectId: "green", environmentId: "stage" }, true);
  await operate("service_action", { service: "app-dev", action: "stop" }, true);
  await operate("service_action", { service: "app-hidden-prod", action: "start" }, true);
  for (const service of ["app-hidden-prod", "app-dev", "worker", " app-stage ", "app-stage"]) {
    // Even an in-scope operator must fail closed when Docker is disabled.
    await operate("get_service_diagnostics", { service }, true);
    await operate("service_action", { service, action: "restart" }, true);
  }
  await operate("get_runtime", { service: "app-hidden-prod" }, true);
  await operate("get_runtime", { service: "app-stage", containerId: "private-fixture-input" }, true);
  await operate("service_action", { service: "worker", action: "stop" }, true);
  await operate("service_action", { service: " app-stage ", action: "stop" }, true);
  await operate("service_action", { service: "app-stage", action: "remove" }, true);
  await operate("manage_env", { service: "app-stage", mode: "replace", env: "KEY=private-fixture-input" }, true);
  await operate("get_project_context_graph", { projectId: "green", includeLogs: true }, true);
  assert.deepEqual(writes(), []);
  await operate("service_action", { service: "app-stage", action: "stop" });
  await operate("service_action", { service: "app-stage", action: "start" });
  assert.deepEqual(writes(), [
    ["/api/application.stop", { applicationId: "app-stage" }],
    ["/api/application.start", { applicationId: "app-stage" }],
  ]);
  assert.ok(calls.every(({ url, auth }) => !url.includes("hidden") && !auth));

  // The CLI bridge must cancel the original HTTP request. A separate POST
  // carrying the notification cannot reach a stateless request's handler.
  const controller = new AbortController();
  let release;
  const paused = new Promise(resolve => { release = resolve; });
  beforeDetail.push(() => {
    controller.abort(new Error("cancel pending stop"));
    return paused;
  });
  await assert.rejects(operate("service_action", { service: "app-stage", action: "stop" },
    false, { signal: controller.signal }), /cancel pending stop/);
  assert.equal((await operate("get_access")).role, "operator");
  const audit = createInterface({ input: gateway.stderr });
  const outcome = new Promise(resolve => audit.on("line", line => {
    const entry = JSON.parse(line);
    if (entry.tool === "service_action") resolve(entry.ok);
  }));
  release();
  assert.equal(await outcome, false);
  audit.close();
  gateway.stderr.resume();
  assert.equal(writes().length, 2);

  // Pause a valid stop request inside service lookup. Revocation must block
  // the pending write as well as future calls through the same stdio process.
  beforeDetail.push(() => owner("revoke", "--id", operator.id));
  const denied = { code: -32000, message: /access denied/i };
  await assert.rejects(operate("service_action", { service: "app-stage", action: "stop" }), denied);
  assert.equal(writes().length, 2);
  const previous = calls.length;
  await assert.rejects(operate("service_action", { service: "app-stage", action: "stop" }), denied);
  await assert.rejects(operate("service_action", { service: "app-stage", action: "restart" }), denied);
  await assert.rejects(operate("get_runtime", { service: "app-stage" }), denied);
  await assert.rejects(operate("get_service_diagnostics", { service: "app-stage" }), denied);
  assert.equal(calls.length, previous);
  assert.deepEqual((await read("list_services")).map((s) => s.id), ["app-dev"]);
});
