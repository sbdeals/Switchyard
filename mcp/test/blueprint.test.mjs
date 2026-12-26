import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

process.env.DOKPLOY_EMAIL = "test@example.test";
process.env.DOKPLOY_PASSWORD = "test-password";
delete process.env.SWITCHYARD_BLUEPRINT_LLM_URL;
const { createServer } = await import("../dist/server.js");
const { TOOLS } = await import("../dist/tools.js");
const plan = TOOLS.find((tool) => tool.name === "plan_blueprint");
const apply = TOOLS.find((tool) => tool.name === "apply_blueprint");

const blueprint = {
  version: 1, name: "Gateway", description: "Web app for testing",
  inputs: [{ key: "AUTH", label: "Access key", type: "secret", required: true }],
  databases: [], services: [{
    id: "web", name: "web", source: { type: "docker", image: "nginx:alpine" }, port: 80,
    env: { AUTH: "${{input.AUTH}}", PASSWORD: "${{secret:32}}" },
  }],
  connections: [], postDeployNotes: ["Check the home page."],
};
const inputs = { AUTH: "never-display-this" };
const args = { blueprint, inputs, projectId: "project-1" };
const projects = [
  { projectId: "project-1", name: "Demo", environments: [
    { name: "production", environmentId: "prod", isDefault: false },
    { name: "testing", environmentId: "test", isDefault: true },
  ] },
  { projectId: "project-2", name: "Other", environments: [{ name: "dev", environmentId: "other" }] },
];

function dokploy(t, fail) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const path = new URL(input).pathname.slice("/api/".length);
    if (path === "auth/sign-in/email") return new Response(null, { headers: { "set-cookie": "session=mock" } });
    const body = init.body && JSON.parse(init.body);
    calls.push({ path, body, headers: init.headers });
    if (path === fail) return Response.json({ error: "backend-secret", ...body }, { status: 500 });
    if (path === "project.all") return Response.json(projects);
    if (path === "application.create" || path === "application.one") {
      return Response.json({ applicationId: "app-1", appName: "web-1", name: "web" });
    }
    return Response.json({});
  });
  return calls;
}

function output(result, expectedError = false) {
  assert.equal(result.isError === true, expectedError, result.content[0].text);
  assert.doesNotMatch(JSON.stringify(result), /never-display-this|backend-secret|test-password/);
  return JSON.parse(result.content[0].text);
}

test("MCP previews objects, JSON, YAML and descriptions read-only through the registered tool", async (t) => {
  const calls = dokploy(t);
  assert.equal(plan.annotations.readOnlyHint, true);
  assert.equal(apply.annotations.readOnlyHint, false);
  const server = createServer();
  const client = new Client({ name: "test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(() => client.close());
  const preview = async (args) => output(await client.callTool({ name: "plan_blueprint", arguments: args }));
  const initial = await preview({ blueprint });
  assert.deepEqual(initial.plan.missingInputs, ["AUTH"]);
  assert.equal(initial.plan.readyToDeploy, false);
  for (const source of [initial.yaml, JSON.stringify(blueprint)]) {
    const result = await preview({ blueprint: source, inputs });
    assert.deepEqual(result.blueprint, initial.blueprint);
    assert.equal(result.plan.readyToDeploy, true);
    assert.equal(result.plan.generatedSecrets[0].preview, "<generated-secret:32>");
  }
  const { plan: generated } = await preview({ prompt: "Build an API with Postgres, Redis and a worker" });
  assert.ok(generated.resources.some((r) => r.kind === "postgres"));
  assert.ok(generated.resources.some((r) => r.role === "worker"));
  assert.deepEqual(calls, []);
});

test("rejects ambiguous sources, validation failures and missing inputs before contacting Dokploy", async (t) => {
  const calls = dokploy(t);
  for (const params of [{}, { prompt: "build me a website", blueprint }]) {
    assert.match(output(await plan.handler(params), true).error, /exactly one/);
  }
  const invalid = { ...blueprint, version: 2 };
  assert.ok(output(await plan.handler({ blueprint: invalid }), true).errors.length);
  assert.ok(output(await apply.handler({ ...args, blueprint: invalid }), true).errors.length);
  assert.deepEqual(output(await apply.handler({ ...args, inputs: {} }), true).missingInputs, ["AUTH"]);
  assert.deepEqual(calls, []);
});

test("project/environment mismatches never fall back to another environment or create a project", async (t) => {
  const calls = dokploy(t);
  for (const target of [{ environmentId: "other" }, { projectId: "missing" }]) {
    assert.match(output(await apply.handler({ ...args, ...target }), true).error, /project or environment/);
  }
  assert.deepEqual(calls.map((c) => c.path), ["project.all", "project.all"]);
});

for (const deploy of [false, true]) {
  test(`apply targets the selected project's ${deploy ? "explicit" : "default"} environment and respects autoDeploy`, async (t) => {
    const calls = dokploy(t);
    const target = deploy ? { autoDeploy: true, environmentId: "prod" } : {};
    const result = output(await apply.handler({ ...args, ...target }));
    assert.equal(result.ok, true);
    assert.equal(result.created[0].id, "app-1");
    assert.equal(calls.find((c) => c.path === "application.create").body.environmentId, deploy ? "prod" : "test");
    assert.equal(calls.some((c) => c.path === "application.deploy"), deploy);
    assert.ok(calls.every((c) => c.headers.Cookie === "session=mock" && c.headers.Origin));
    const env = calls.find((c) => c.path === "application.saveEnvironment").body.env;
    assert.match(env, /AUTH=never-display-this/);
    const password = env.match(/^PASSWORD=(.+)$/m)[1];
    assert.ok(password.length >= 32);
    assert.ok(!JSON.stringify(result).includes(password));
  });
}

test("MCP returns sanitized partial failure and recovery details, including for upstream echoes", async (t) => {
  const calls = dokploy(t, "application.saveEnvironment");
  const result = output(await apply.handler({ ...args, autoDeploy: true }), true);
  assert.equal(result.ok, false);
  assert.ok(result.steps.some((s) => s.status === "failed"));
  assert.ok(result.rollback.length);
  assert.ok(!calls.some((c) => c.path === "application.deploy"));
  const env = calls.find((c) => c.path === "application.saveEnvironment").body.env;
  assert.ok(!JSON.stringify(result).includes(env.match(/^PASSWORD=(.+)$/m)[1]));
});

test("MCP redacts discovery errors before any resources are created", async (t) => {
  const calls = dokploy(t, "project.all");
  const result = output(await apply.handler(args), true);
  assert.match(result.error, /Check Dokploy/);
  assert.equal(calls.length, 1);
});

test("apply rejects an environment id repeated under a different project", async (t) => {
  const calls = dokploy(t);
  projects.push({ projectId: "another", name: "Other", environments: [{ name: "dev", environmentId: "test" }] });
  t.after(() => { projects.pop(); });
  assert.match(output(await apply.handler(args), true).error, /ambiguous/);
  assert.deepEqual(calls.map(({ path }) => path), ["project.all"]);
});

test("apply cannot reconfigure an existing service returned by create", async (t) => {
  const calls = dokploy(t);
  const other = projects[1].environments[0];
  other.applications = [{ applicationId: "app-1" }];
  t.after(() => { delete other.applications; });
  const result = output(await apply.handler({ ...args, autoDeploy: true }), true);
  assert.equal(result.ok, false);
  assert.deepEqual(result.created, []);
  assert.deepEqual(calls.map(({ path }) => path), ["project.all", "application.create"]);
});
