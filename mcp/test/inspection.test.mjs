import assert from "node:assert/strict";
import test from "node:test";
import Docker from "dockerode";

process.env.DOKPLOY_URL = "http://localhost:3000";
process.env.DOKPLOY_EMAIL = "test@example.com";
process.env.DOKPLOY_PASSWORD = "canary-password";
process.env.SWITCHYARD_MCP_DISABLE_DOCKER = "1";
const { inspectionTools } = await import("../dist/inspection.js");
const scope = { projectId: "shop", environmentId: "dev" };
const service = { service: "api" };
const tools = (grant) => Object.fromEntries(inspectionTools(grant).map(t => [t.name, t]));

function workspace(t, overrides = {}) {
  const requests = [];
  const docker = t.mock.method(Docker.prototype, "listContainers", async () => []);
  t.after(() => {
    assert.equal(docker.mock.callCount(), 0);
    assert.ok(requests.every(([method]) => method === "GET"));
  });
  t.mock.method(globalThis, "fetch", async (url, { method }) => {
    const { pathname, search } = new URL(url);
    const path = pathname.slice(5) + search;
    if (path === "auth/sign-in/email") return Response.json({}, { headers: { "set-cookie": "session=canary-session" } });
    requests.push([method, path]);
    switch (path) {
      case "project.all": return Response.json([{
        projectId: "shop", name: "Shop", env: "PROJECT_KEY=canary-project", environments: [{
          ...scope, name: "Development", env: "SHARED_KEY=canary-shared",
          applications: [{ applicationId: "api" }], postgres: [{ postgresId: "db" }], compose: [{ composeId: "worker" }],
        }, {
          projectId: "shop", environmentId: "prod", name: "Production", env: "",
          applications: [{ applicationId: "other" }],
        }],
      }]);
      case "application.one?applicationId=api": return Response.json({
        ...scope, applicationId: "api", applicationStatus: "done", serverId: null,
        name: "Frontend", appName: "shop-web", sourceType: "docker", dockerImage: "vendor/web:1",
        env: "PORT=3000\nAPI_KEY=canary-value\nCERT=-----BEGIN PRIVATE KEY-----\nCANARYBASE64=\n-----END PRIVATE KEY-----",
        domains: [{ host: "shop.test", path: "canary-path" }, { host: "shop.test" },
          { host: "canary-value.test" }, { host: "canary-session" }, { host: "https://canary-host" }],
        deployments: Array.from({ length: 8 }, (_, i) => ({
          status: i === 7 ? "failed" : "success", createdAt: "2026-10-0" + (i + 1) + "T01:02:03Z",
          startedAt: "canary-start", title: "canary-title", deploymentId: "canary-id", commit: "canary-commit",
        })),
        ...overrides,
      });
      case "postgres.one?postgresId=db": return Response.json({
        ...scope, postgresId: "db", name: "DB", databasePassword: "canary-db",
      });
      case "compose.one?composeId=worker": return Response.json({
        ...scope, composeId: "worker", name: "Queue", composeStatus: "running", composeFile: "services: {}",
      });
      case "application.one?applicationId=other": return Response.json({
        ...scope, environmentId: "prod", applicationId: "other", name: "canary-other",
      });
      default: return new Response("canary-diagnostic", { status: 500 });
    }
  });
  return requests;
}

async function read(tool, args) {
  const result = await tool.handler(args);
  assert.doesNotMatch(JSON.stringify(result), /canary/i);
  assert.ok(!result.isError, tool.name);
  return JSON.parse(result.content[0].text);
}

test("inspection schemas reject arbitrary arguments and invalid limits before contacting Dokploy", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected"); });
  const { get_service, list_deployments, get_environment_health } = tools(scope);
  for (const [tool, args] of [
    [get_service, { service: "../other" }], [get_service, { ...service, includeLogs: true }],
    [get_environment_health, {}], [get_environment_health, { ...scope, environmentId: "" }],
    ...[0, 6, 1.5, "1", null].map(limit => [list_deployments, { ...service, limit }]),
  ]) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal((await tool.handler(args)).isError, true);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("service inspection uses the same redaction rules for trusted and delegated reads", async (t) => {
  workspace(t);
  for (const [grant, query] of [[undefined, { service: "Frontend" }], [scope, service]]) {
    const app = await read(tools(grant).get_service, query);
    assert.deepEqual(app, {
      trust: "data-only", asOf: app.asOf, ...scope, serviceId: "api",
      name: "Frontend", appName: "shop-web", kind: "application", status: "unknown", runtimeHealth: "unavailable",
      sourceType: "docker", dockerImage: "vendor/web:1", domains: ["shop.test"], variableKeys: ["API_KEY", "CERT", "PORT"],
    });
  }
});

test("an exact service ID avoids unrelated service detail requests, including in owner mode", async (t) => {
  const paths = workspace(t);
  for (const grant of [undefined, scope]) {
    paths.length = 0;
    await read(tools(grant).get_service, service);
    assert.deepEqual(paths.map(([, path]) => path), ["project.all", "application.one?applicationId=api"]);
  }
});

test("history returns at most five normalized, newest-first deployment summaries", async (t) => {
  const changes = {};
  workspace(t, changes);
  const { list_deployments } = tools(scope);
  const history = await read(list_deployments, service);
  assert.equal(history.deployments.length, 5);
  assert.deepEqual(history.deployments[0], {
    status: "error", createdAt: "2026-10-08T01:02:03.000Z", startedAt: null, finishedAt: null,
  });
  const recent = await read(list_deployments, { ...service, limit: 2 });
  assert.deepEqual(recent.deployments.map(d => d.status), ["error", "completed"]);
  assert.equal(recent.runtimeHealth, "unavailable");
  changes.deployments = [{ status: "canary-status", createdAt: "canary-time" }];
  assert.deepEqual((await read(list_deployments, service)).deployments, [
    { status: "unknown", createdAt: null, startedAt: null, finishedAt: null },
  ]);
  assert.deepEqual((await read(list_deployments, { service: "db" })).deployments, []);
});

test("environment triage separates deployment failures from lifecycle state and runtime health", async (t) => {
  const paths = workspace(t);
  const health = await read(tools(scope).get_environment_health, scope);
  assert.equal(health.total, 3);
  assert.equal(health.runtimeHealth, "unavailable");
  assert.deepEqual(health.counts, { done: 0, running: 1, idle: 0, error: 0, unknown: 2, cancelled: 0,
    "not-running": 0, degraded: 0, checking: 0 });
  assert.equal(health.needsAttention, 2);
  assert.deepEqual(health.services.map(s => [s.serviceId, s.status, s.latestDeployment, s.attention]), [
    ["api", "unknown", "error", ["service-unknown", "latest-deployment-failed"]],
    ["db", "unknown", null, ["service-unknown"]],
    ["worker", "running", null, []],
  ]);
  assert.ok(paths.every(([, path]) => !path.includes("other")));
});

test("direct calls cannot inspect another environment, use a name as a delegated ID or trust wrong details", async (t) => {
  const changes = {};
  const paths = workspace(t, changes);
  const { get_service, list_deployments, get_environment_health } = tools(scope);
  for (const [tool, args] of [
    [get_service, { service: "Frontend" }], [get_service, { service: "other" }],
    [list_deployments, { service: "other" }], [get_environment_health, { ...scope, environmentId: "prod" }],
    [get_environment_health, { ...scope, projectId: "canary-project" }],
  ]) {
    const result = await tool.handler(args);
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /canary|other|Frontend/);
  }
  assert.ok(paths.every(([, path]) => !path.includes("other")));
  changes.environmentId = "prod";
  for (const tool of [get_service, list_deployments]) {
    assert.equal((await tool.handler(service)).isError, true);
  }
});

test("delegated reports reject domain or deployment metadata belonging to a different service", async (t) => {
  const changes = {
    domains: [{ applicationId: "api", composeId: null, host: "shop.test" }],
    deployments: [{ applicationId: "api", composeId: null, status: "done" }],
  };
  workspace(t, changes);
  const { get_service, list_deployments } = tools(scope);
  assert.deepEqual((await read(get_service, service)).domains, ["shop.test"]);
  assert.equal((await read(list_deployments, service)).deployments.length, 1);
  changes.domains = [{ applicationId: "other", host: "canary-domain.test" }];
  const denied = await get_service.handler(service);
  assert.equal(denied.isError, true);
  assert.doesNotMatch(JSON.stringify(denied), /canary/);
  changes.domains = [];
  for (const owner of [{ applicationId: "other" }, { composeId: "worker" }]) {
    changes.deployments = [{ ...owner, status: "done" }];
    assert.equal((await list_deployments.handler(service)).isError, true);
  }
});
