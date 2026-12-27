import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

process.env.DOKPLOY_URL = "https://dokploy.test";
process.env.DOKPLOY_EMAIL = "test@example.test";
process.env.DOKPLOY_PASSWORD = "test-password";

const { TOOLS } = await import("../dist/tools.js");
const fixture = JSON.parse(await readFile(new URL("./fixtures/list-services.json", import.meta.url), "utf8"));

function mockDokploy(t) {
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    const path = url.pathname.replace(/^\/api\//, "") + url.search;
    if (path === "auth/sign-in/email") {
      return new Response(null, { headers: { "set-cookie": "session=test-session" } });
    }
    if (path === "project.all") return Response.json(fixture.projects);
    assert.ok(Object.hasOwn(fixture.details, path), `Unexpected request: ${path}`);
    return Response.json(fixture.details[path]);
  });
}

const production = {
  projectId: "project-shop", projectName: "Shop", runtimeHealth: "unavailable",
  environmentId: "env-production", environmentName: "Production",
};
const staging = { ...production, environmentId: "env-staging", environmentName: "Staging" };

test("list_projects starts with the default environment, whatever Dokploy's order is", async (t) => {
  const environments = [
    { environmentId: "env-3", name: "staging", isDefault: false },
    { environmentId: "env-1", name: "production", isDefault: true },
    { environmentId: "env-2", name: "preview", isDefault: false },
  ];
  t.mock.method(globalThis, "fetch", async (input) => String(input).includes("project.all")
    ? Response.json([{ projectId: "p", name: "Shop", environments }])
    : new Response(null, { headers: { "set-cookie": "session=test-session" } }));
  const result = await TOOLS.find((tool) => tool.name === "list_projects").handler({});
  assert.match(result.content[0].text, /production[^]*preview[^]*staging/);
});

test("list_services returns only metadata for applications, compose, and every database engine", async (t) => {
  mockDokploy(t);
  const result = await TOOLS.find((tool) => tool.name === "list_services").handler({});
  assert.notEqual(result.isError, true);
  const output = result.content[0].text;
  assert.doesNotMatch(JSON.stringify(result), /secret-/);
  assert.doesNotMatch(output, /"(?:env|buildArgs|buildSecrets|password|databasePassword|rootPassword|config|composeFile)"\s*:/);
  assert.deepEqual(JSON.parse(output), [
    { kind: "database", id: "db-mariadb", name: "MariaDB", appName: "shop-mariadb", status: "running", engine: "mariadb", ...staging },
    { kind: "database", id: "db-mongo", name: "Mongo", appName: "shop-mongo", status: "error", engine: "mongo", ...staging },
    { kind: "database", id: "db-mysql", name: "MySQL", appName: "shop-mysql", status: "idle", engine: "mysql", ...production },
    { kind: "database", id: "db-postgres", name: "Postgres", appName: "shop-postgres", status: "running", engine: "postgres", ...production },
    { kind: "database", id: "db-redis", name: "Redis", appName: "shop-redis", status: "running", engine: "redis", ...production },
    { kind: "application", id: "app-web", name: "Web", appName: "shop-web", status: "running", ...production },
    { kind: "compose", id: "compose-worker", name: "Worker", appName: "shop-worker", status: "idle", ...staging },
  ]);
});

test("manage_env reads list only keys when resolving a service by name, appName, or id", async (t) => {
  mockDokploy(t);
  const manageEnv = TOOLS.find((tool) => tool.name === "manage_env");
  for (const [path, detail] of Object.entries(fixture.details)) {
    const [type, query] = path.split(".one?");
    const id = new URLSearchParams(query).values().next().value;
    const kind = type === "application" || type === "compose" ? type : "database";
    for (const service of [detail.name, detail.appName, id]) {
      const result = await manageEnv.handler({ service, mode: "read" });
      assert.notEqual(result.isError, true, service);
      assert.deepEqual(JSON.parse(result.content[0].text), {
        service: detail.name, kind, keys: detail.env.split("\n").map((row) => row.split("=")[0]),
      });
    }
  }
});

test("discovery rejects nested secrets in public metadata and malformed project lists", async (t) => {
  let projects = fixture.projects;
  t.mock.method(globalThis, "fetch", async (input) => {
    const path = new URL(input).pathname;
    if (path.endsWith("sign-in/email")) return new Response(null, { headers: { "set-cookie": "session=test" } });
    if (path.endsWith("project.all")) return Response.json(projects);
    return Response.json({ name: "x", appName: { password: "secret-private" } });
  });
  const invoke = (name) => TOOLS.find((tool) => tool.name === name).handler({});
  const services = await invoke("list_services");
  assert.equal(services.isError, true);
  assert.doesNotMatch(JSON.stringify(services), /secret-private/);
  for (projects of [[{ ...fixture.projects[0], name: { apiKey: "secret-private" } }], { length: 0 }]) {
    const result = await invoke("list_projects");
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /secret-private/);
  }
});

test("service resolution checks detail identity and ownership before writes or Docker access", async (t) => {
  const calls = [];
  let detail;
  t.mock.method(globalThis, "fetch", async (input) => {
    const path = new URL(input).pathname;
    if (path.endsWith("sign-in/email")) return new Response(null, { headers: { "set-cookie": "session=test" } });
    if (path.endsWith("project.all")) return Response.json([{ projectId: "shop", name: "Shop",
      environments: [{ name: "Production", environmentId: "prod", applications: [{ applicationId: "api" }] }],
    }]);
    calls.push(path);
    return Response.json({ appName: "api", name: "canary", serverId: null, ...detail });
  });
  for (detail of [
    { projectId: "foreign" }, { applicationId: "other" }, { environmentId: "dev" },
    { environment: { project: { projectId: "foreign" } } }, { environment: { environmentId: "dev" } },
  ]) {
    for (const name of ["service_action", "get_logs", "get_metrics"]) {
      const args = name === "service_action" ? { service: "api", action: "remove" } : { service: "api" };
      const result = await TOOLS.find((tool) => tool.name === name).handler(args);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /different service or scope/);
      assert.doesNotMatch(JSON.stringify(result), /canary/);
    }
  }
  assert.deepEqual(calls, Array(15).fill("/api/application.one"));
});

test("a deployment request is never reported as a successful runtime", async (t) => {
  const posts = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const path = new URL(input).pathname.slice(5);
    if (path === "auth/sign-in/email") return new Response(null, { headers: { "set-cookie": "session=test" } });
    if (path === "project.all") return Response.json(fixture.projects);
    if (init.method === "POST") posts.push(path);
    const kind = path.split(".")[0];
    return Response.json({ [kind + "Id"]: kind === "application" ? "app-web" : "new-id", name: "Web", appName: "web", applicationStatus: "done" });
  });
  for (const [name, args] of [
    ["deploy_image", { image: "nginx:alpine" }], ["deploy_repo", { repoUrl: "https://example.org/shop.git" }],
    ["deploy_compose", { composeYaml: "services: {}" }], ["create_database", { engine: "redis" }],
    ["service_action", { service: "app-web", action: "deploy" }],
  ]) {
    const result = await TOOLS.find(t => t.name === name).handler({ ...args, environmentId: production.environmentId });
    assert.ok(!result.isError, name);
    const response = JSON.parse(result.content[0].text);
    assert.equal(response.deploymentRequested, true);
    assert.ok(response.created?.id || response.service === "app-web");
    assert.equal(response.deployed, undefined);
  }
  assert.equal(posts.filter(p => p.endsWith(".deploy")).length, 5);
});

test("manage_env omits apparent keys inside credentials", async (t) => {
  const web = fixture.details["application.one?applicationId=app-web"];
  const previous = web.env;
  t.after(() => { web.env = previous; });
  web.env = "KEY=-----BEGIN PRIVATE KEY-----\nCANARYBASE64=\n-----END PRIVATE KEY-----\nPUBLIC=yes\n" +
    'VALUE="unclosed\nCANARYLINE=secret';
  mockDokploy(t);
  const result = await TOOLS.find(({ name }) => name === "manage_env").handler({ service: "app-web", mode: "read" });
  assert.deepEqual(JSON.parse(result.content[0].text).keys, ["KEY", "PUBLIC"]);
  assert.doesNotMatch(JSON.stringify(result), /canary/i);
});
