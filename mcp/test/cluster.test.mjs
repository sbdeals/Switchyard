import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { createClusterServer } from "../dist/cluster.js";

const fingerprint = "AAAA-BBBB-CCCC-DDDD";
const deviceId = randomUUID();
const jobId = randomUUID();
const app = { image: "nginx:alpine", port: 80 };
const ai = { model: "small:1", prompt: "test" };
const saved = { name: "Device", model: "small:1", kind: "ollama", url: "http://127.0.0.1:11434" };
async function session(t, role) {
  const admin = role === "admin";
  const state = {
    calls: [], revoked: false,
    view: admin ? { devices: [{ id: deviceId, status: "pending", fingerprint }], jobs: [] }
      : { role, projectId: "one", jobs: [] },
  };
  const server = await createClusterServer(!admin, async (route, body) => {
    state.calls.push({ route, body });
    if (state.revoked) throw new Error("canary secret");
    return body ? { ok: true } : state.view;
  });
  const client = new Client({ name: "test", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(right);
  await client.connect(left);
  const { tools } = await client.listTools();
  state.names = tools.map(tool => tool.name).sort();
  const validator = new AjvJsonSchemaValidator();
  for (const { inputSchema, name } of tools) {
    assert.equal(inputSchema.additionalProperties, false, name);
    validator.getValidator(inputSchema);
    for (const field of Object.values(inputSchema.properties)) {
      assert.ok(["string", "integer", "boolean"].includes(field.type), name);
      assert.ok(field.description, name);
    }
  }
  state.call = async (name, args = {}, denied = false) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(!!result.isError, denied, name + JSON.stringify(result));
    assert.doesNotMatch(JSON.stringify(result), /canary/);
    if (!denied) return JSON.parse(result.content[0].text);
  };
  return state;
}

test("viewers get scoped reads only, operators add pool writes without a project or device override", async t => {
  const viewer = await session(t, "viewer");
  const operator = await session(t, "operator");
  assert.deepEqual(viewer.names, ["get_access", "list_jobs"]);
  assert.deepEqual(operator.names, ["cancel_job", "get_access", "list_jobs", "move_app", "request_app", "resume_app", "run_ai", "run_app"]);
  assert.deepEqual(await viewer.call("get_access"), { projectId: "one", role: "viewer" });
  assert.deepEqual(await operator.call("list_jobs"), operator.view);
  await viewer.call("run_app", app, true);
  await viewer.call("cancel_job", { jobId }, true);
  await viewer.call("move_app", { jobId }, true);
  await viewer.call("resume_app", { jobId }, true);
  await viewer.call("request_app", { jobId }, true);
  await operator.call("list_devices", {}, true);
  await operator.call("list_ai", {}, true);
  await operator.call("run_app", { ...app, projectId: "other" }, true);
  await operator.call("run_app", { ...app, portable: false }, true);
  await operator.call("run_ai", { ...ai, portable: true }, true);
  await operator.call("resume_app", { jobId, deviceId }, true);
  await operator.call("resume_app", { jobId, projectId: "other" }, true);
  await operator.call("run_ai", { ...ai, deviceId }, true);
  await operator.call("move_app", { jobId, deviceId }, true);
  await operator.call("move_app", { jobId, projectId: "other" }, true);
  for (const args of [
    { deviceId }, { projectId: "other" }, { headers: { cookie: "canary" } }, { url: "https://other.test" },
    { path: "//other.test" }, { path: "/\\other.test" }, { path: "/#test" }, { path: "/\r\n" },
    { method: "HEAD", body: "test" }, { method: "PUT", body: "é".repeat(32769) }, { method: "CONNECT" },
    { contentType: "text/plain\r\nCookie: canary" },
  ]) await operator.call("request_app", { jobId, ...args }, true);
  await operator.call("run_app", { ...app, "canary secret": "canary" }, true);
  await operator.call("constructor", {}, true);
  assert.equal(viewer.calls.length, 2);
  assert.equal(operator.calls.length, 2);
  await operator.call("run_app", { ...app, portable: true });
  await operator.call("run_ai", ai);
  await operator.call("move_app", { jobId });
  await operator.call("resume_app", { jobId });
  await operator.call("request_app", { jobId });
  await operator.call("cancel_job", { jobId });
  assert.ok(operator.calls.every(c => c.route === "/api/devices"));
  assert.deepEqual(operator.calls.slice(2).map(c => c.body), [
    { action: "run", projectId: "one", portable: true, task: { kind: "app", ...app } },
    { action: "run", projectId: "one", task: { kind: "ai", ...ai } },
    { action: "move", jobId },
    { action: "resume", jobId },
    { action: "request", jobId, method: "GET", path: "/" },
    { action: "cancel", jobId },
  ]);
  operator.view.projectId = "other";
  await operator.call("list_jobs", {}, true);
  operator.revoked = true;
  await operator.call("get_access", {}, true);
  await operator.call("run_ai", ai, true);
  assert.equal(operator.calls.length, 11);
});

test("admin tools check approval fingerprint, protect expiry and never accept keys or issue grants", async t => {
  const { names, calls, call } = await session(t, "admin");
  assert.deepEqual(names, [
    "approve_device", "cancel_job", "configure_device", "connect_ai", "discover_ai", "drain_device", "get_access",
    "list_ai", "list_devices", "list_team", "move_app", "remove_ai", "request_app", "reset_ai", "resume_app", "revoke_device", "revoke_team_member",
    "run_ai", "run_app", "select_ai", "test_ai",
  ]);
  const input = { deviceId, roles: "pool,delegate", projectIds: "one,two" };
  await call("approve_device", { ...input, fingerprint: "1111-2222-3333-4444" }, true);
  await call("approve_device", { ...input, fingerprint, roles: "owner" }, true);
  await call("configure_device", { ...input, permanent: true, ttlHours: 1 }, true);
  await call("connect_ai", { ...saved, key: "canary" }, true);
  await call("connect_ai", { ...saved, url: "https://user:canary@localhost" }, true);
  await call("invite", {}, true);
  await call("run_app", app, true);
  assert.ok(calls.every(c => c.body === undefined));
  await call("approve_device", { ...input, fingerprint, ttlHours: 1 });
  assert.deepEqual(calls.at(-1).body, { action: "approve", deviceId, roles: ["pool", "delegate"], projectIds: ["one", "two"], ttlHours: 1 });
  await call("configure_device", input);
  assert.equal(calls.at(-1).body.keepExpiry, true);
  await call("configure_device", { ...input, permanent: true });
  assert.equal(calls.at(-1).body.keepExpiry, undefined);
  await call("drain_device", { deviceId });
  await call("revoke_device", { deviceId });
  await call("list_team");
  await call("revoke_team_member", { id: deviceId });
  assert.deepEqual(calls.at(-1), { route: "/api/team", body: { action: "revoke", id: deviceId } });
  await call("run_app", { ...app, deviceId, projectId: "one" });
  assert.deepEqual(calls.at(-1).body, { action: "run", deviceId, projectId: "one", task: { kind: "app", ...app } });
  await call("run_app", { ...app, portable: true, deviceId, projectId: "one" });
  assert.deepEqual(calls.at(-1).body, { action: "run", deviceId, projectId: "one", portable: true, task: { kind: "app", ...app } });
  await call("resume_app", { jobId });
  assert.deepEqual(calls.at(-1).body, { action: "resume", jobId });
  await call("move_app", { jobId, deviceId });
  assert.deepEqual(calls.at(-1), { route: "/api/devices", body: { action: "move", jobId, deviceId } });
  await call("request_app", { jobId, method: "PATCH", path: "/notes", body: "Hello" });
  assert.deepEqual(calls.at(-1).body, { action: "request", jobId, method: "PATCH", path: "/notes", body: "Hello" });
  await call("list_ai");
  await call("discover_ai", { projectId: "one" });
  await call("connect_ai", saved);
  await call("select_ai", { id: "builtin", projectId: "one" });
  await call("reset_ai", { projectId: "one" });
  assert.deepEqual(calls.at(-1).body, { action: "select", id: null, projectId: "one" });
  await call("test_ai", { id: "model" });
  await call("remove_ai", { id: "model" });
  assert.ok(calls.slice(-7).every(c => c.route === "/api/ai/connections"));
});
