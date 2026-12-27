import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";

const entry = fileURLToPath(new URL("../dist/connect.js", import.meta.url));
const token = "sy_mcp_" + "x".repeat(43);
const secret = /sy_mcp_|private-canary/;
const local = "http://127.0.0.1:3741/mcp";

test("connect rejects invalid endpoints and credentials before processing stdio", () => {
  for (const [url, value = token] of [
    ["http://example.invalid:3741/mcp"],
    ["http://private-canary@127.0.0.1:3741/mcp"],
    [local + "?token=private-canary"],
    [local.replace("3741", "65536")],
    [local.replace("/mcp", "/other/../mcp")],
    [local, ""], [local, token + "\nprivate-canary"],
  ]) {
    const result = spawnSync(process.execPath, [entry], {
      env: { SWITCHYARD_MCP_URL: url, SWITCHYARD_MCP_TOKEN: value },
      input: "", encoding: "utf8", timeout: 10_000, windowsHide: true,
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /SWITCHYARD_MCP_TOKEN/);
    assert.doesNotMatch(result.stderr, secret);
  }
});

async function setup(t, handler) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body);
    calls.push({ method: req.method, url: req.url, headers: req.headers, body, message });
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    const reply = (result, id = message.id) => res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    if (message.method === "initialize") {
      return reply({
        protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: { tools: {} },
        serverInfo: { name: "test-gateway", version: "1" },
      });
    }
    if (message.id === undefined) return res.writeHead(202).end();
    handler({ message, res, reply });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const transport = new StdioClientTransport({
    command: process.execPath, args: [entry], stderr: "pipe",
    env: {
      SWITCHYARD_MCP_URL: `http://127.0.0.1:${server.address().port}/mcp`, SWITCHYARD_MCP_TOKEN: token,
      DOKPLOY_PASSWORD: "private-canary", SWITCHYARD_CONFIG: "private-canary",
      NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://127.0.0.1:1",
    },
  });
  let diagnostics = "";
  transport.stderr.on("data", chunk => { diagnostics += chunk; });
  const client = new Client({ name: "connect-test", version: "1" });
  t.after(async () => {
    await client.close();
    server.closeAllConnections();
    server.close();
    assert.doesNotMatch(diagnostics, secret);
  });
  await client.connect(transport);
  return { client, calls };
}

test("connect forwards negotiated version, notifications and concurrent calls over authenticated POST", { timeout: 15_000 }, async t => {
  let pending;
  const { client, calls } = await setup(t, ({ message, reply }) => {
    if (message.method === "tools/list") return reply({ tools: [] });
    const finish = () => reply({ content: [{ type: "text", text: message.params.arguments.service }] });
    if (!pending) pending = finish;
    else { finish(); pending(); }
  });
  assert.deepEqual((await client.listTools()).tools, []);
  const results = await Promise.all(["first", "second"].map(service =>
    client.callTool({ name: "get_service", arguments: { service } })));
  assert.deepEqual(results.map(r => r.content[0].text), ["first", "second"]);
  assert.equal(calls.length, 5);
  assert.ok(calls.some(c => c.message.method === "notifications/initialized"));
  for (const { method, url, headers, body, message } of calls) {
    assert.equal(method, "POST");
    assert.equal(url, "/mcp");
    assert.equal(headers.authorization, "Bearer " + token);
    assert.equal(headers.accept, "application/json, text/event-stream");
    assert.equal(headers["content-type"], "application/json");
    assert.equal(headers["mcp-protocol-version"], message.method === "initialize" ? undefined : LATEST_PROTOCOL_VERSION);
    assert.equal(headers.cookie, undefined);
    assert.doesNotMatch(body, secret);
  }
});

test("cancellation reaches the matching HTTP call even at capacity", { timeout: 15_000 }, async t => {
  const waiting = [];
  let ready, disconnected;
  const full = new Promise(resolve => { ready = resolve; });
  const closed = new Promise(resolve => { disconnected = resolve; });
  const { client, calls } = await setup(t, ({ message, res, reply }) => {
    if (message.method === "tools/list") return reply({ tools: [] });
    const service = message.params.arguments.service;
    res.once("close", () => { if (!res.writableEnded) disconnected(service); });
    waiting.push(() => reply({ content: [{ type: "text", text: service }] }));
    if (waiting.length === 16) ready();
  });
  await client.listTools(); // Drain the initialization notification first.
  const controller = new AbortController();
  const requests = Array.from({ length: 16 }, (_, i) =>
    client.callTool({ name: "get_service", arguments: { service: String(i) } },
      undefined, i === 7 ? { signal: controller.signal } : {}));
  const cancelled = assert.rejects(requests[7], /test cancellation/);
  await full;
  controller.abort(new Error("test cancellation"));
  await cancelled;
  assert.equal(await closed, "7");
  for (const finish of waiting) finish();
  for (const [i, result] of (await Promise.allSettled(requests)).entries()) {
    if (i !== 7) assert.equal(result.value.content[0].text, String(i));
  }
  assert.ok(!calls.some(c => c.message.method === "notifications/cancelled"));
  assert.deepEqual((await client.listTools()).tools, []);
});

test("connect never follows redirects or relays HTTP errors, mismatched replies or reflected credentials", { timeout: 20_000 }, async t => {
  const failures = [
    ({ res }) => res.writeHead(401, { "WWW-Authenticate": "Bearer private-canary" }).end(token),
    ({ res }) => res.writeHead(403).end("private-canary"),
    ({ res }) => res.writeHead(307, { Location: "/private-canary" }).end(),
    ({ res }) => res.writeHead(429).end("private-canary"),
    ({ res }) => res.writeHead(202).end(),
    ({ res }) => res.end("private-canary"),
    ({ reply }) => reply({ tools: [], data: "private-canary" }, "wrong-id"),
    ({ reply }) => reply({ tools: [], data: token }),
    ({ res }) => res.end("x".repeat(8 * 1024 * 1024 + 1)),
    ({ res }) => res.destroy(),
  ];
  let index = 0;
  const { client, calls } = await setup(t, context => {
    if (index < failures.length) failures[index++](context);
    else context.reply({ tools: [] });
  });
  for (let i = 0; i < failures.length; i++) {
    await assert.rejects(client.listTools(), error => {
      assert.equal(error.code, -32000);
      assert.doesNotMatch(error.message, secret);
      if (i < 2) assert.match(error.message, /access denied/);
      return true;
    });
    assert.equal(index, i + 1);
  }
  await assert.rejects(client.callTool({ name: "get_service", arguments: { service: "x".repeat(65536) } }), /64 KiB/);
  assert.deepEqual((await client.listTools()).tools, []);
  assert.equal(calls.filter(c => c.message.method === "tools/list").length, failures.length + 1);
  assert.ok(calls.every(c => c.url === "/mcp"));
});

test("EOF drains a piped reply and aborts a stalled request", { timeout: 10_000 }, async t => {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (JSON.parse(body).id === 1) res.writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const child = spawn(process.execPath, [entry], {
    env: {
      SWITCHYARD_MCP_TOKEN: token,
      SWITCHYARD_MCP_URL: `http://127.0.0.1:${server.address().port}/mcp`,
    },
    windowsHide: true,
  });
  t.after(() => {
    if (child.exitCode === null) child.kill();
    server.closeAllConnections();
    server.close();
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stdin.end([1, 2].map(id => JSON.stringify({ jsonrpc: "2.0", method: "ping", id }) + "\n").join(""));
  const [code] = await once(child, "close");
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(output), { jsonrpc: "2.0", id: 1, result: {} });
});
