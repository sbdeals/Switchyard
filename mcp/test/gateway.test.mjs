import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { grantAudience } from "../dist/grants.js";

const token = () => "sy_mcp_" + randomBytes(32).toString("base64url");
const viewer = token(), operator = token();
const email = "owner@example.invalid";
const privateData = /sy_mcp_|private-canary|tokenHash/;
const list = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
const call = (name, args = {}) => JSON.stringify({
  jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
});

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

test("stateless HTTP gateway", { timeout: 30_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "switchyard gateway "));
  const file = join(directory, "grants.json");
  const save = (...grants) => writeFileSync(file, JSON.stringify({ version: 1, grants }), { mode: 0o600 });
  const calls = [];
  let revokeOnLookup = false;
  let disconnectOnLookup;
  const dokploy = createServer((req, res) => {
    calls.push(req.url);
    req.resume();
    if (req.url === "/api/auth/sign-in/email") {
      res.setHeader("set-cookie", "session=private-canary");
      return res.end("{}");
    }
    if (req.url === "/api/project.all") return res.end(JSON.stringify([{
      projectId: "stage", name: "Stage",
      environments: [{ environmentId: "dev", name: "Dev", applications: [{ applicationId: "app" }] }],
    }]));
    if (req.url === "/api/application.one?applicationId=app") {
      if (revokeOnLookup) save(read);
      if (disconnectOnLookup) {
        disconnectOnLookup();
        return setTimeout(() => res.end(JSON.stringify({
          applicationId: "app", environmentId: "dev", name: "worker",
        })), 100);
      }
      return res.end(JSON.stringify({ applicationId: "app", environmentId: "dev", name: "worker" }));
    }
    res.end("{}");
  });
  const base = "http://127.0.0.1:" + await listen(dokploy);
  const grant = (secret, projectId, role) => ({
    id: randomBytes(16).toString("hex"), name: "private-canary", projectId, role,
    expiresAt: Date.now() + 120_000, audience: grantAudience(base, email),
    tokenHash: createHash("sha256").update(secret).digest("hex"),
  });
  const read = grant(viewer, "shop", "viewer"), operate = grant(operator, "stage", "operator");
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  const gateway = spawn(process.execPath, [fileURLToPath(new URL("../dist/gateway.js", import.meta.url))], {
    windowsHide: true, env: {
      DOKPLOY_URL: base, DOKPLOY_EMAIL: email, DOKPLOY_PASSWORD: "private-canary",
      SWITCHYARD_MCP_GRANTS_FILE: file, SWITCHYARD_MCP_PORT: String(port),
    },
  });
  let diagnostics = "";
  t.after(async () => {
    if (gateway.pid && gateway.exitCode === null && gateway.signalCode === null) {
      const closed = once(gateway, "close");
      gateway.kill();
      await closed;
    }
    dokploy.closeAllConnections();
    dokploy.close();
    rmSync(directory, { recursive: true, force: true });
    assert.doesNotMatch(diagnostics, privateData);
  });
  await new Promise((resolve, reject) => {
    gateway.once("error", reject);
    gateway.once("exit", () => reject(new Error(diagnostics)));
    gateway.stderr.on("data", chunk => {
      diagnostics += chunk;
      if (diagnostics.includes("ready")) resolve();
    });
  });

  // node:http preserves duplicate Authorization fields and allows a custom Host.
  async function post(secret, body = list, headers = {}, path = "/mcp") {
    const req = request({
      host: "127.0.0.1", port, path, method: "POST", signal: AbortSignal.timeout(8_000),
      headers: {
        accept: "application/json, text/event-stream", "content-type": "application/json",
        ...(secret && { authorization: "Bearer " + secret }), ...headers,
      },
    });
    req.end(body);
    const [res] = await once(req, "response");
    let text = "";
    for await (const chunk of res) text += chunk;
    assert.equal(res.headers["cache-control"], "no-store");
    assert.doesNotMatch(text, privateData);
    return { status: res.statusCode, text };
  }

  await t.test("missing, invalid, ambiguous, expired or rebound grants fail closed", async () => {
    assert.equal((await post(viewer)).status, 401);
    writeFileSync(file, "{", { mode: 0o600 });
    assert.equal((await post(viewer)).status, 401);
    for (const records of [
      [{ ...read, role: "owner" }], [{ ...read, expiresAt: Date.now() - 1 }],
      [{ ...read, audience: grantAudience(base, "different@example.invalid") }],
      [{ ...read, audience: grantAudience(base + "/other", email) }],
      [read, { ...operate, tokenHash: read.tokenHash }], [read, { ...operate, id: read.id }],
    ]) {
      save(...records);
      assert.equal((await post(viewer)).status, 401);
    }
    save(read, operate);
    assert.equal((await post(viewer)).status, 200);
  });

  await t.test("rejects browser traffic, malformed or oversized bodies and ambiguous credentials", async () => {
    save(read, operate);
    for (const [expected, ...args] of [
      [401, null], [401, token()], [404, viewer, list, {}, "/mcp?token=private-canary"],
      [401, viewer, list, { authorization: ["Bearer " + viewer, "Bearer " + operator] }],
      [403, viewer, list, { host: "other.invalid" }], [403, viewer, list, { origin: "null" }],
      [403, viewer, list, { cookie: "session=private-canary" }],
      [415, viewer, list, { "content-encoding": "gzip" }], [415, viewer, list, { "content-type": "text/plain" }],
      [400, viewer, "[" + list + "]"], [400, viewer, "{"], [400, viewer, Buffer.from([255])],
      [413, viewer, " ".repeat(65537)], [413, viewer, " ".repeat(65537), { "transfer-encoding": "chunked" }],
    ]) assert.equal((await post(...args)).status, expected);
    assert.equal((await post(viewer, list.padEnd(65536))).status, 200);
    assert.deepEqual(calls, []);
  });

  await t.test("simultaneous calls with identical IDs get independent scopes and schemas", async () => {
    save(read, operate);
    await Promise.all(Array.from({ length: 6 }, async (_, i) => {
      const [secret, expected] = i % 2 ? [viewer, read] : [operator, operate];
      const [catalog, access] = await Promise.all([post(secret), post(secret, call("get_access"))]);
      const { tools } = JSON.parse(catalog.text).result;
      const action = tools.find(tool => tool.name === "service_action");
      if (secret === viewer) assert.equal(action, undefined);
      else assert.deepEqual(action.inputSchema.properties.action.enum, ["start", "stop"]);
      assert.ok(tools.every(tool => tool.name === "service_action" || tool.annotations.readOnlyHint));
      const info = JSON.parse(JSON.parse(access.text).result.content[0].text);
      assert.equal(info.role, expected.role);
      assert.deepEqual(info.scope, { projectId: expected.projectId });
    }));
    assert.deepEqual(calls, []);
  });

  await t.test("a direct SDK client cannot invoke hidden tools or change variable values", async t => {
    save(read, operate);
    const client = new Client({ name: "gateway-test", version: "1" });
    t.after(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + port + "/mcp"), {
      requestInit: { headers: { Authorization: "Bearer " + viewer } },
    }));
    const { tools } = await client.listTools();
    assert.equal(tools.length, 8);
    for (const [name, args] of [
      ["service_action", { service: "app", action: "stop" }],
      ["get_logs", { service: "app" }],
      ["manage_env", { service: "app", mode: "replace", env: "KEY=private-canary" }],
    ]) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true);
      assert.doesNotMatch(JSON.stringify(result), privateData);
    }
    assert.deepEqual(calls, []);
  });

  await t.test("an operator disconnecting during lookup cancels the pending write", async () => {
    save(read, operate);
    const req = request({
      host: "127.0.0.1", port, path: "/mcp", method: "POST",
      headers: {
        accept: "application/json, text/event-stream", "content-type": "application/json",
        authorization: "Bearer " + operator,
      },
    });
    req.on("error", () => {}); // expected disconnect
    const finished = once(gateway.stderr, "data");
    disconnectOnLookup = () => req.destroy();
    req.end(call("service_action", { service: "app", action: "stop" }));
    const [audit] = await finished;
    disconnectOnLookup = undefined;
    assert.equal(JSON.parse(String(audit)).ok, false);
    assert.ok(calls.includes("/api/application.one?applicationId=app"));
    assert.ok(!calls.includes("/api/application.stop"));
  });

  await t.test("revocation during the service lookup prevents the pending write", async () => {
    save(read, operate);
    const stop = call("service_action", { service: "app", action: "stop" });
    revokeOnLookup = true;
    assert.equal((await post(operator, stop)).status, 401);
    assert.ok(calls.includes("/api/application.one?applicationId=app"));
    assert.ok(!calls.includes("/api/application.stop"));
    assert.equal((await post(operator)).status, 401);
    assert.equal((await post(viewer)).status, 200);
    revokeOnLookup = false;
    save(read, operate);
    assert.equal((await post(operator, stop)).status, 200);
    assert.equal(calls.filter(path => path === "/api/application.stop").length, 1);
  });
});
