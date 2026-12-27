import assert from "node:assert/strict";
import test from "node:test";
import Docker from "dockerode";

process.env.DOKPLOY_URL = "http://localhost:3000";
process.env.DOKPLOY_EMAIL = "owner@example.invalid";
process.env.DOKPLOY_PASSWORD = "canary-password";
process.env.SWITCHYARD_MCP_DISABLE_DOCKER = "0";
const {
  ENGINES, findService, getProjectContextGraph, getServiceContext, listProjects,
  listServices, scopedServiceAction,
} = await import("../dist/dokploy.js");

const project = { projectId: "shop" };
const grant = { ...project, environmentId: "staging" };

function fixture() {
  const staging = {
    name: "Staging", environmentId: "staging", env: "LOCAL=canary-local",
    applications: [{ applicationId: "api" }],
  };
  const prod = { name: "Production", environmentId: "prod", redis: [{ redisId: "cache" }] };
  const foreign = { name: "Foreign", environmentId: "other", applications: [{ applicationId: "hidden" }] };
  const projects = [
    { ...project, name: "Shop", env: "PROJECT=canary-project", environments: [staging, prod] },
    { projectId: "private", name: "Private", environments: [foreign] },
  ];
  const api = {
    applicationId: "api", environmentId: "staging", name: "Web", appName: "shop-web",
    env: "TOKEN=canary-token", replicas: 5, serverId: null, dependsOn: ["cache", "hidden"],
  };
  const details = {
    "application.one?applicationId=api": api,
    "redis.one?redisId=cache": { redisId: "cache", environment: { environmentId: "prod" } },
    "application.one?applicationId=hidden": { applicationId: "hidden", environmentId: "other", name: "Web" },
  };
  return { staging, prod, foreign, projects, api, details };
}

function workspace(t) {
  const state = { ...fixture(), calls: [], writes: [], status: 200 };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { pathname, search } = new URL(url);
    const path = pathname.slice("/api/".length) + search;
    if (path === "auth/sign-in/email") {
      return new Response(null, { headers: { "set-cookie": "session=canary-session" } });
    }
    state.calls.push(path);
    if (init.method === "POST") {
      state.writes.push([path, JSON.parse(init.body)]);
      return Response.json({}, { status: state.status });
    }
    if (path === "project.all") return Response.json(state.projects);
    const result = Response.json(state.details[path]);
    await state.afterDetail?.(path);
    return result;
  });
  return state;
}

test("environment grants filter discovery before detail and require exact service IDs", async (t) => {
  const state = workspace(t);
  assert.deepEqual(await listProjects(grant), [
    { ...project, name: "Shop", environments: [{ name: "Staging", environmentId: "staging" }] },
  ]);
  assert.deepEqual((await listServices(grant)).map((s) => s.id), ["api"]);
  for (const id of ["Web", "shop-web", "API", " api ", "hidden", "cache", "missing"]) {
    await assert.rejects(findService(id, grant), /unavailable/);
    await assert.rejects(scopedServiceAction(grant, id, "stop"), /unavailable/);
  }
  assert.deepEqual(state.calls.filter((p) => p !== "project.all"), ["application.one?applicationId=api"]);
  assert.deepEqual(state.writes, []);
  assert.deepEqual((await listServices(project)).map((s) => s.id), ["cache", "api"]);
});

test("restricted discovery masks credentials in labels and rejects arbitrary statuses", async (t) => {
  const state = workspace(t);
  state.api.name = "canary-token";
  state.api.appName = "canary-session";
  state.api.applicationStatus = "canary-password";
  state.projects[0].name = "canary-project";
  state.staging.name = "canary-local";
  const { restrictedTools } = await import("../dist/tools.js");
  const tools = restrictedTools({ role: "viewer", scope: grant, expiresAt: Date.now() + 5000 });
  for (const name of ["list_projects", "list_services", "manage_env"]) {
    const result = await tools.find(tool => tool.name === name).handler(
      name === "manage_env" ? { service: "api", mode: "read" } : {},
    );
    assert.ok(!result.isError, name);
    assert.doesNotMatch(JSON.stringify(result), /canary-/);
    if (name === "list_services") assert.equal(JSON.parse(result.content[0].text)[0].status, "unknown");
  }
});

test("owners can still resolve names and exact IDs skip unrelated service detail", async (t) => {
  const state = workspace(t);
  assert.equal((await getServiceContext("api")).services[0].serviceId, "api");
  assert.deepEqual(state.calls, ["project.all", "application.one?applicationId=api"]);
  assert.equal((await findService("shop-web")).id, "api");
});

test("simultaneous readers with different grants never share scope", async (t) => {
  workspace(t);
  await Promise.all(Array.from({ length: 24 }, async (_, i) => {
    const scope = i % 2 ? grant : { projectId: "private" };
    assert.deepEqual((await listServices(scope)).map((s) => s.id), i % 2 ? ["api"] : ["hidden"]);
  }));
});

test("legacy grant graphs narrow implicit scope, redact shared and service data, and never reach Docker", async (t) => {
  const state = workspace(t);
  const list = t.mock.method(Docker.prototype, "listContainers", async () => []);
  for (const options of [{ projectId: "private" }, { ...project, environmentId: "prod" }, { ...grant, includeLogs: true }]) {
    await assert.rejects(getProjectContextGraph(options, grant));
  }
  assert.deepEqual(state.calls, []);
  for (const graph of [await getProjectContextGraph(project, grant), await getServiceContext("api", grant)]) {
    assert.deepEqual(graph.scope, grant);
    assert.deepEqual(graph.services.map((s) => s.serviceId), ["api"]);
    assert.deepEqual(graph.services[0].envShape.map((v) => v.key), ["PROJECT", "LOCAL", "TOKEN"]);
    assert.equal(graph.services[0].status, "unknown");
    assert.deepEqual(graph.logs, []);
    assert.deepEqual(graph.edges, []);
    assert.doesNotMatch(JSON.stringify(graph), /canary|cache|hidden/);
  }
  assert.equal(list.mock.callCount(), 0);
});

test("runtime grants reject conflicting Docker names before filtering, without querying hidden service detail", async (t) => {
  const state = workspace(t);
  const list = t.mock.method(Docker.prototype, "listContainers", async () => []);
  const { restrictedTools } = await import("../dist/tools.js");
  state.prod.redis[0].appName = "cache";
  const access = { role: "operator", scope: { ...grant, runtime: true }, expiresAt: Date.now() + 60_000, stillAllowed: () => true };
  const tools = restrictedTools(access);
  const call = (name, args = { service: "api" }) => tools.find(tool => tool.name === name).handler(args);
  state.api.applicationStatus = "done";
  for (const [listed, hidden] of [[undefined, "shop-web"], ["shop-web", "shop-web"], ["moved", undefined]]) {
    state.staging.applications[0].appName = listed;
    state.foreign.applications[0].appName = hidden;
    assert.equal(JSON.parse((await call("get_runtime")).content[0].text).health, "unavailable");
    assert.equal(JSON.parse((await call("list_services", {})).content[0].text)[0].status, "unknown");
    assert.equal((await call("get_service_diagnostics")).isError, true);
    assert.equal((await call("service_action", { service: "api", action: "restart" })).isError, true);
  }
  assert.equal(list.mock.callCount(), 0);
  assert.ok(state.calls.every(p => p === "project.all" || p === "application.one?applicationId=api"));
  assert.deepEqual(state.writes, []);
});

test("compact trees need an independent host index and never fetch hidden details on behalf of a grant", async (t) => {
  const state = workspace(t);
  const { readSelectorIndex, getRuntime, getDiagnostics, restartById } = await import("../dist/dokploy.js");
  const list = t.mock.method(Docker.prototype, "listContainers", async () => []);
  t.mock.method(Docker.prototype, "listServices", async () => []);
  const hidden = state.details["application.one?applicationId=hidden"];
  state.details["redis.one?redisId=cache"].appName = "cache";
  hidden.appName = "shop-web";
  let index = await readSelectorIndex();
  assert.doesNotMatch(JSON.stringify([...index]), /canary-/);
  const scoped = { ...grant, runtime: true, selectors: async () => index };
  state.calls.length = 0;
  assert.equal((await getRuntime("api", scoped)).health, "unavailable");
  await assert.rejects(getDiagnostics("api", scoped));
  await assert.rejects(restartById("api", scoped, () => true));
  assert.equal(list.mock.callCount(), 0);
  assert.ok(state.calls.every(p => p === "project.all" || p === "application.one?applicationId=api"));
  assert.equal((await getRuntime("api")).health, "unavailable");
  hidden.appName = "other-web";
  index = await readSelectorIndex();
  state.calls.length = 0;
  assert.equal((await getRuntime("api", scoped)).health, "not-running");
  assert.equal(list.mock.callCount(), 1);
  // New, moved or renamed services must not inherit an old selector.
  state.foreign.applications.push({ applicationId: "new" });
  assert.equal((await getRuntime("api", scoped)).health, "unavailable");
  state.foreign.applications.pop();
  state.api.appName = "renamed";
  assert.equal((await getRuntime("api", scoped)).health, "unavailable");
  assert.equal(list.mock.callCount(), 1);
  assert.ok(state.calls.every(p => p === "project.all" || p === "application.one?applicationId=api"));
});

test("a newly conflicting Docker name during the final scope check stops restart", async (t) => {
  const state = workspace(t);
  const { restartById } = await import("../dist/dokploy.js");
  state.prod.redis[0].appName = "cache";
  state.foreign.applications[0].appName = "other-web";
  state.staging.applications[0].appName = "shop-web";
  const Labels = { "com.docker.swarm.service.name": "shop-web", "com.docker.swarm.service.id": "manager-id" };
  t.mock.method(Docker.prototype, "listContainers", async () => [{ Id: "a".repeat(64), State: "running", Labels }]);
  t.mock.method(Docker.prototype, "listServices", async () => [{ ID: "manager-id", Spec: { Name: "shop-web" } }]);
  const get = t.mock.method(Docker.prototype, "getContainer", () => { throw new Error("must not inspect"); });
  let calls = 0;
  state.afterDetail = () => { if (++calls === 2) state.foreign.applications[0].appName = "shop-web"; };
  await assert.rejects(restartById("api", { ...grant, runtime: true }, () => true), /confirmed 0/);
  assert.equal(calls, 2);
  assert.equal(get.mock.callCount(), 0);
});

test("scoped list_projects masks labels using only missing, granted environment detail", async (t) => {
  const { staging, projects, details, calls } = workspace(t);
  const path = "environment.one?environmentId=staging";
  delete staging.env;
  projects[0].name = staging.name = "canary-local";
  details[path] = { ...grant, env: "LOCAL=canary-local" };
  assert.deepEqual(await listProjects(grant), [
    { ...project, name: "[REDACTED]", environments: [{ name: "[REDACTED]", environmentId: "staging" }] },
  ]);
  assert.deepEqual(calls, ["project.all", path]);

  calls.length = 0;
  await listProjects();
  assert.deepEqual(calls, ["project.all"]);

  const { restrictedTools } = await import("../dist/tools.js");
  const list = restrictedTools({ role: "viewer" }).find(tool => tool.name === "list_projects");
  details["environment.one?environmentId=prod"] = { ...project, environmentId: "prod" };
  details["environment.one?environmentId=other"] = { projectId: "private", environmentId: "other" };
  const result = await list.handler({});
  assert.doesNotMatch(JSON.stringify(result), /canary-local/);
  assert.equal(JSON.parse(result.content[0].text)[0].name, "[REDACTED]");
});

test("delegated shared-variable reads verify environment.one ownership", async (t) => {
  const { staging, details } = workspace(t);
  delete staging.env;
  const path = "environment.one?environmentId=staging";
  for (const value of [{}, { ...grant, projectId: "private" }, { ...grant, environmentId: "prod" },
    { ...grant, project: { projectId: "private" } }]) {
    details[path] = { ...value, env: "FOREIGN=canary" };
    await assert.rejects(listProjects(grant));
    await assert.rejects(getProjectContextGraph(grant, grant));
    await assert.rejects(getServiceContext("api", grant));
  }
  details[path] = { ...grant, env: "LOCAL=canary-local" };
  assert.doesNotMatch(JSON.stringify(await getServiceContext("api", grant)), /canary/);
});

test("ambiguous ownership and stale grants fail before detail or actions", async (t) => {
  const state = workspace(t);
  for (const scope of [{ projectId: "missing" }, { ...grant, environmentId: "other" }]) {
    await assert.rejects(listProjects(scope));
    await assert.rejects(scopedServiceAction(scope, "api", "stop"));
  }
  for (const change of [
    ({ projects }) => projects.push({ ...project, name: "Other", environments: [] }),
    ({ foreign }) => { foreign.environmentId = "staging"; },
    ({ foreign }) => { foreign.compose = [{ composeId: "api" }]; },
    ({ staging }) => { staging.projectId = "private"; },
    ({ staging }) => { staging.project = { projectId: "private" }; },
    ({ staging }) => { staging.applications[0].environmentId = "other"; },
    ({ staging }) => { staging.applications[0].environment = { project: { projectId: "private" } }; },
  ]) {
    Object.assign(state, fixture());
    change(state);
    await assert.rejects(listServices(grant));
    await assert.rejects(getProjectContextGraph(grant, grant));
    await assert.rejects(scopedServiceAction(grant, "api", "start"));
  }
  assert.deepEqual(new Set(state.calls), new Set(["project.all"]));
});

test("missing identity or conflicting ownership in detail fails closed, even with a valid tree", async (t) => {
  const state = workspace(t);
  for (const override of [
    { applicationId: undefined }, { applicationId: "other" }, { environmentId: undefined },
    { environmentId: "prod" }, { projectId: "private" }, { environment: "other" },
    { environment: { environmentId: "other" } }, { environment: { project: { projectId: "private" } } },
    { domains: [{ applicationId: "hidden", host: "private.invalid" }] },
    { deployments: [{ composeId: "api", status: "done" }] },
  ]) {
    Object.assign(state, fixture());
    Object.assign(state.api, override);
    await assert.rejects(listServices(grant));
    await assert.rejects(getServiceContext("api", grant));
    await assert.rejects(scopedServiceAction(grant, "api", "start"));
  }
  assert.deepEqual(state.writes, []);
});

test("start/stop require fresh ownership, reject other verbs and never replay an action on 401", async (t) => {
  const state = workspace(t);
  for (const verb of ["remove", "deploy", "delete", "START", "start/../remove"]) {
    await assert.rejects(scopedServiceAction(grant, "api", verb));
  }
  assert.deepEqual(state.calls, []);
  state.status = 401;
  await assert.rejects(scopedServiceAction(grant, "api", "stop"), /401/);
  state.status = 200;
  state.afterDetail = () => state.foreign.applications.push(state.staging.applications.pop());
  await assert.rejects(scopedServiceAction(grant, "api", "start"));
  assert.deepEqual(state.writes, [["application.stop", { applicationId: "api" }]]);
});

test("a token revoked during lookup cancels the action immediately before POST", async (t) => {
  const state = workspace(t);
  let allowed = true;
  state.afterDetail = () => { allowed = false; };
  const check = t.mock.fn(() => allowed);
  await assert.rejects(scopedServiceAction(grant, "api", "stop", check), /unavailable/);
  assert.deepEqual(state.calls, ["project.all", "application.one?applicationId=api", "project.all"]);
  assert.equal(check.mock.callCount(), 1);
  assert.deepEqual(state.writes, []);
});

test("all existing resource kinds dispatch only by verified ID, never scaling with Docker", async (t) => {
  const { staging, details, writes } = workspace(t);
  const scale = t.mock.method(Docker.prototype, "getService", () => { throw new Error("unexpected Docker call"); });
  const expected = [];
  for (const type of ["application", "compose", ...ENGINES]) {
    const id = type === "application" ? "api" : type + "-id";
    const body = { [type + "Id"]: id };
    if (type !== "application") {
      staging[type] = [body];
      details[`${type}.one?${type}Id=${id}`] = { ...body, ...grant };
    }
    for (const action of ["start", "stop"]) {
      await scopedServiceAction(grant, id, action);
      expected.push([type + "." + action, body]);
    }
  }
  assert.deepEqual(writes, expected);
  assert.equal(scale.mock.callCount(), 0);
});

test("a delegated graph bounds concurrent environment and service reads", async (t) => {
  const state = workspace(t);
  state.projects[0].environments = Array.from({ length: 25 }, (_, i) => {
    const environmentId = "env" + i;
    const applicationId = "app" + i;
    state.details["environment.one?environmentId=" + environmentId] = { ...project, environmentId };
    state.details["application.one?applicationId=" + applicationId] = { applicationId, environmentId };
    return { environmentId, name: environmentId, applications: [{ applicationId }] };
  });
  let pending = 0;
  let peak = 0;
  state.afterDetail = async () => {
    peak = Math.max(peak, ++pending);
    await new Promise((resolve) => setImmediate(resolve));
    pending--;
  };
  assert.equal((await getProjectContextGraph(project, project)).services.length, 25);
  assert.equal(peak, 8);
});
