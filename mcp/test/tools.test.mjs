import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";

import { createServer } from "../dist/server.js";
import { TOOLS } from "../dist/tools.js";

const MINIMAL_ARGS = {
  plan_blueprint: {}, // Exactly one of prompt or blueprint is checked by the handler.
  apply_blueprint: { projectId: "project-1", blueprint: "version: 1" },
  list_projects: {},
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

test("service_action is annotated destructive", () => {
  const sa = TOOLS.find((t) => t.name === "service_action");
  assert.ok(sa?.annotations?.destructiveHint, "service_action should be destructiveHint");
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
    for (const [key, field] of Object.entries(properties)) {
      const label = `${name}.${key}`;
      assert.ok(["string", "integer", "boolean"].includes(field.type), label);
      assert.ok(field.description?.trim(), label);
      // Keep fields inline. No references, unions or nullable wrappers.
      for (const keyword of Object.keys(field)) {
        assert.ok(["type", "description", "enum", "minimum", "maximum", "minLength"].includes(keyword), label);
      }
      if (field.enum) {
        assert.equal(field.type, "string", label);
        assert.ok(field.enum.length && field.enum.every((value) => typeof value === "string"), label);
        assert.equal(new Set(field.enum).size, field.enum.length, label);
      }
    }
  }
});

test("stdio server rejects invalid arguments before sign-in and handles missing credentials", async (t) => {
  // The standalone server reads its env at import time. Start a separate
  // process with no email so even a developer's configured shell stays offline.
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
    env: { DOKPLOY_EMAIL: "", DOKPLOY_PASSWORD: "diagnostic-canary" },
    stderr: "pipe",
  });
  let diagnostics = "";
  transport.stderr.on("data", (chunk) => { diagnostics += chunk; });
  const client = new Client({ name: "stdio-test", version: "0.0.0" });
  t.after(() => client.close());
  await client.connect(transport);
  for (const [name, args] of [
    ["list_projects", { unexpected: true }],
    ["get_logs", { service: "web", unexpected: "diagnostic-canary" }],
    ["get_logs", { service: "web", tail: 2001 }],
    ["service_action", { service: " ", action: "remove" }],
    ["service_action", { service: "web", action: "replace" }],
    ["deploy_repo", {}],
  ]) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, name);
    assert.match(result.content[0].text, /invalid arguments/i, name);
    assert.doesNotMatch(JSON.stringify(result), /diagnostic-canary/);
  }
  const result = await client.callTool({ name: "list_projects", arguments: {} });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /DOKPLOY_EMAIL/);
  assert.doesNotMatch(diagnostics + JSON.stringify(result), /diagnostic-canary/);
});
