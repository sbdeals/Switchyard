import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { z } from "zod";

import { createServer } from "../dist/server.js";
import { registerTools, TOOLS } from "../dist/tools.js";

const BLUEPRINT = JSON.stringify({
  version: 1, name: "Gateway", description: "A web service",
  inputs: [{ key: "AUTH", label: "Access key", type: "secret", required: true }],
  services: [{
    id: "web", name: "web", source: { type: "docker", image: "nginx:alpine" },
    env: { AUTH: "${{input.AUTH}}" },
  }],
});

const MINIMAL_ARGS = {
  get_access: {},
  get_runtime: { service: "web" },
  get_service: { service: "web" },
  get_service_diagnostics: { service: "web" },
  list_deployments: { service: "web" },
  get_environment_health: { projectId: "project-1", environmentId: "env-1" },
  plan_blueprint: {}, // Exactly one of prompt or blueprint is checked by the handler.
  apply_blueprint: { projectId: "project-1", blueprint: BLUEPRINT },
  list_projects: {},
  get_project_context_graph: { projectId: "project-1" },
  list_services: {},
  deploy_image: { image: "nginx:alpine" },
  deploy_repo: { repoUrl: "https://example.org/repo.git" },
  deploy_compose: { composeYaml: "services: {}" },
  service_action: { service: "web", action: "stop" },
  get_logs: { service: "web" },
  get_metrics: { service: "web" },
  manage_env: { service: "web", mode: "read" },
  manage_domain: { service: "web", host: "example.org" },
  create_database: { engine: "postgres" },
};
const EXPECTED = Object.keys(MINIMAL_ARGS).sort();

test("TOOLS covers exactly the expected tool set", () => {
  const names = TOOLS.map((t) => t.name).sort();
  assert.deepEqual(names, EXPECTED);
});

test("every tool has a title, description, and object input schema", () => {
  for (const t of TOOLS) {
    assert.ok(t.title, `${t.name} missing title`);
    assert.ok(t.description && t.description.length > 10, `${t.name} missing description`);
    assert.equal(typeof t.inputSchema, "object", `${t.name} inputSchema not an object`);
  }
});

test("service_action advertises restart as destructive and agrees with the owner grant", async () => {
  const sa = TOOLS.find((t) => t.name === "service_action");
  assert.ok(sa?.annotations?.destructiveHint, "service_action should be destructiveHint");
  const access = await TOOLS.find(t => t.name === "get_access").handler({});
  const actions = JSON.parse(access.content[0].text).serviceActions;
  assert.deepEqual([...actions].sort(), ["deploy", "remove", "restart", "start", "stop"]);
  assert.deepEqual(sa.inputSchema.action.options, actions);
});

test("all registrations use strict Zod objects, including tools without arguments", () => {
  const registered = [];
  registerTools({
    registerTool(name, { inputSchema }) {
      registered.push(name);
      assert.ok(inputSchema instanceof z.ZodObject, name);
      const args = MINIMAL_ARGS[name];
      assert.equal(inputSchema.safeParse(args).success, true, name);
      assert.equal(inputSchema.safeParse({ ...args, unexpected: true }).success, false, name);
    },
  });
  assert.deepEqual(registered.sort(), EXPECTED);
});

test("Codex compatibility: MCP exposes closed JSON object schemas with flat, documented arguments", async (t) => {
  const server = createServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const client = new Client({ name: "test-client", version: "0.0.0" });
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await client.connect(clientTransport);

  const { tools } = await client.listTools();
  const validator = new AjvJsonSchemaValidator();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, EXPECTED);

  for (const { name, description, inputSchema } of tools) {
    assert.ok(description?.trim().length > 10, name);
    const { type, properties, required = [], additionalProperties, $schema, ...rest } = inputSchema;
    assert.equal(type, "object", name);
    assert.equal(additionalProperties, false, name);
    assert.deepEqual(rest, {}, name);
    const shape = TOOLS.find((tool) => tool.name === name).inputSchema;
    assert.deepEqual(Object.keys(properties).sort(), Object.keys(shape).sort(), name);
    const example = MINIMAL_ARGS[name];
    assert.deepEqual([...required].sort(), Object.keys(example).sort(), name);
    const validate = validator.getValidator(inputSchema);
    assert.equal(validate(example).valid, true, name);
    assert.equal(validate({ ...example, unexpected: true }).valid, false, name);
    for (const key of required) {
      const partial = { ...example };
      delete partial[key];
      assert.equal(validate(partial).valid, false, `${name} requires ${key}`);
    }
    for (const [key, field] of Object.entries(properties)) {
      const label = `${name}.${key}`;
      assert.equal(validate({ ...example, [key]: null }).valid, false, label);
      assert.ok(["string", "integer", "boolean"].includes(field.type), label);
      assert.ok(field.description?.trim(), label);
      // Keep fields inline. No references, unions or nullable wrappers.
      for (const keyword of Object.keys(field)) {
        assert.ok(["type", "description", "enum", "minimum", "maximum", "minLength", "maxLength"].includes(keyword), label);
      }
      if (field.type === "string" && !field.enum) {
        assert.ok(field.maxLength > 0 && field.maxLength <= 512_000, label);
        const excessive = { ...example, [key]: "x".repeat(field.maxLength + 1) };
        assert.equal(validate(excessive).valid, false, label);
        assert.equal(z.object(shape).strict().safeParse(excessive).success, false, label);
      }
      if (field.enum) {
        assert.equal(field.type, "string", label);
        assert.ok(field.enum.length && field.enum.every((value) => typeof value === "string"), label);
        assert.equal(new Set(field.enum).size, field.enum.length, label);
      }
    }
  }
});

async function stdioClient(t) {
  // The standalone server reads its env at import time. Start a separate
  // process with no email so even a developer's configured shell stays offline.
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
    env: { DOKPLOY_EMAIL: "", DOKPLOY_PASSWORD: "diagnostic-canary", SWITCHYARD_BLUEPRINT_LLM_URL: "" },
    stderr: "pipe",
  });
  let diagnostics = "";
  transport.stderr.on("data", (chunk) => { diagnostics += chunk; });
  const client = new Client({ name: "stdio-test", version: "0.0.0" });
  t.after(async () => {
    await client.close();
    assert.doesNotMatch(diagnostics, /diagnostic-canary/);
  });
  await client.connect(transport);
  return client;
}

test("server constructs and exposes the tool list over MCP", async (t) => {
  const client = await stdioClient(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), EXPECTED);
  for (const { name, inputSchema } of tools) {
    assert.equal(inputSchema.type, "object", name);
    assert.equal(inputSchema.additionalProperties, false, name);
  }
});

test("calling a tool without credentials returns a tool error, not a crash", async (t) => {
  const client = await stdioClient(t);
  const failure = await client.callTool({ name: "list_projects", arguments: {} });
  assert.equal(failure.isError, true);
  assert.match(failure.content[0].text, /DOKPLOY_EMAIL/);
  assert.doesNotMatch(JSON.stringify(failure), /diagnostic-canary/);
  // The same server must still be able to plan offline after a failed sign-in.
  const offline = await client.callTool({ name: "plan_blueprint", arguments: { blueprint: BLUEPRINT } });
  assert.deepEqual(JSON.parse(offline.content[0].text).plan.missingInputs, ["AUTH"]);
});

test("stdio server rejects invalid arguments before sign-in and handles missing credentials", async (t) => {
  const client = await stdioClient(t);
  for (const [name, args] of [
    ...Object.entries(MINIMAL_ARGS).map(([name, args]) => [name, { ...args, unexpected: "diagnostic-canary" }]),
    ["list_projects", { unexpected: true }],
    ["get_project_context_graph", { projectId: "../diagnostic-canary" }],
    ["get_project_context_graph", { projectId: "test", environmentId: " " }],
    ["get_project_context_graph", { projectId: "test", includeLogs: "true" }],
    ["get_runtime", { service: " diagnostic-canary " }],
    ["get_service_diagnostics", { service: "../diagnostic-canary" }],
    ["service_action", { service: "web", action: "restart", containerId: "diagnostic-canary" }],
    ["list_projects", { "diagnostic-canary": true }],
    ["deploy_image", { image: "nginx", environmentId: " " }],
    ["deploy_image", { image: "https://side.test/tag" }],
    ["deploy_image", { image: "nginx", name: "two\nlines" }],
    ["deploy_repo", { repoUrl: "https://user:diagnostic-canary@example.org/a" }],
    ["deploy_repo", { repoUrl: "https://example.org/repo?token=diagnostic-canary" }],
    ["deploy_repo", { repoUrl: "https://example.org/repo", branch: "--bad" }],
    ["deploy_compose", { composeYaml: "   " }],
    ["create_database", { engine: "diagnostic-canary" }],
    ["create_database", { engine: "mysql", databasePassword: "diagnostic-canary\nextra" }],
    ["manage_domain", { service: "web", host: "https://example.org" }],
    ["manage_env", { service: "web", mode: "diagnostic-canary" }],
    ["manage_env", { service: "web", mode: "replace", env: "X=one\0two" }],
    ["plan_blueprint", { blueprint: BLUEPRINT, inputs: '{"__proto__":"diagnostic-canary"}' }],
    ["plan_blueprint", { blueprint: BLUEPRINT, inputs: { AUTH: "x".repeat(8193) } }],
    ["get_logs", { service: "web", unexpected: "diagnostic-canary" }],
    ["get_logs", { service: "web", tail: 2001 }],
    ["service_action", { service: " ", action: "remove" }],
    ["service_action", { service: "web", action: "replace" }],
    ["deploy_repo", {}],
    ["plan_blueprint", { blueprint: BLUEPRINT, inputs: '{"AUTH":"diagnostic-canary"' }],
    ["plan_blueprint", { blueprint: BLUEPRINT, inputs: { AUTH: ["diagnostic-canary"] } }],
    ["apply_blueprint", { ...MINIMAL_ARGS.apply_blueprint, inputs: '{"AUTH":{"secret":"diagnostic-canary"}}' }],
    ["apply_blueprint", { ...MINIMAL_ARGS.apply_blueprint, autoDeploy: "false" }],
    ["apply_blueprint", { ...MINIMAL_ARGS.apply_blueprint, environmentId: " " }],
    ["apply_blueprint", { projectId: "project-1" }],
    ["apply_blueprint", { blueprint: BLUEPRINT }],
  ]) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, name);
    assert.match(result.content[0].text, /invalid arguments/i, name);
    assert.doesNotMatch(JSON.stringify(result), /diagnostic-canary/);
  }
  const result = await client.callTool({ name: "list_projects", arguments: {} });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /DOKPLOY_EMAIL/);
  assert.doesNotMatch(JSON.stringify(result), /diagnostic-canary/);
});

test("Codex can plan and submit the reviewed YAML with JSON inputs without exposing secret values", async (t) => {
  const client = await stdioClient(t);
  const inputs = JSON.stringify({ AUTH: "diagnostic-canary" });
  const preview = await client.callTool({ name: "plan_blueprint", arguments: { blueprint: BLUEPRINT, inputs } });
  assert.doesNotMatch(JSON.stringify(preview), /diagnostic-canary/);
  const { plan, yaml } = JSON.parse(preview.content[0].text);
  assert.equal(plan.readyToDeploy, true);
  assert.ok(plan.resources[0].env.some(({ key, secret }) => key === "AUTH" && secret));

  for (const args of [{}, { prompt: "Create a web app", blueprint: yaml }]) {
    const invalid = await client.callTool({ name: "plan_blueprint", arguments: args });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /exactly one/i);
  }

  // With the correct inputs, apply clears validation and reaches the offline
  // server's credential check. No resources can be created in this test.
  const apply = await client.callTool({
    name: "apply_blueprint", arguments: { projectId: "project-1", blueprint: yaml, inputs, autoDeploy: false },
  });
  assert.equal(apply.isError, true);
  assert.match(apply.content[0].text, /Check Dokploy/);
  assert.doesNotMatch(JSON.stringify(apply), /diagnostic-canary/);
});
