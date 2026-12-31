import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startPeer } from "./compute-peer.mjs";

const CHAT = "/v1/chat/completions";
const question = { model: "default", messages: [{ role: "user", content: "Hello" }] };
const post = (value, headers = {}) => ({
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(value),
});
const local = (port) => `http://127.0.0.1:${port}`;

function cleanup(t, server) {
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
}

async function fixture(t, modelHandler, { now, slots = 1 } = {}) {
  const args = ["--port", "0", "--name", "Mac mini", "--slots", String(slots)];
  let host;
  if (modelHandler) {
    host = createServer(modelHandler).listen(0, "127.0.0.1");
    await once(host, "listening");
    cleanup(t, host);
    args.push("--model", "default", "--model-port", String(host.address().port));
  }
  const { server, code, port } = await startPeer(args, now);
  cleanup(t, server);
  assert.equal(server.address().address, "127.0.0.1");
  const call = (path, init) => fetch(local(port) + path, { redirect: "manual", ...init });
  const pair = async () => {
    const response = await call("/pair", post({ code }));
    assert.equal(response.status, 200);
    const { token } = await response.json();
    return (path, init) => call(path, { ...init, headers: { ...init?.headers, authorization: `Bearer ${token}` } });
  };
  return { call, code, pair, host };
}

test("direct CLI launch emits only code and listening port", { timeout: 10_000 }, async (t) => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./compute-peer.mjs", import.meta.url)), "--port", "0"], {
    windowsHide: true, stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const [line] = await once(createInterface({ input: child.stdout }), "line");
  const hello = JSON.parse(line);
  assert.deepEqual(Object.keys(hello).sort(), ["code", "port"]);
  assert.match(hello.code, /^[a-zA-Z0-9_-]{32}$/);
  const paired = await fetch(local(hello.port) + "/pair", post({ code: hello.code }));
  assert.equal(paired.status, 200);
});

test("invalid listener, concurrency and model arguments fail closed", async () => {
  for (const args of [
    ["--port", "65536"], ["--host", "0.0.0.0"], ["--slots", "0"], ["--slots", "1.5"], ["--slots", "33"],
    ["--name", " "], ["--model", "default"], ["--model-port", "2222"],
    ["--model", "default", "--model-port", "https://model.example"],
    ["--model", "../local", "--model-port", "2222"], ["--model", "https://host/model", "--model-port", "2222"],
  ]) await assert.rejects(startPeer(["--port", "0", ...args]));
});

test("non-browser single-use pairing, bearer-only status and irrevocable logout", async (t) => {
  const { call, code } = await fixture(t);
  assert.equal((await call("/status")).status, 401);
  assert.equal((await call("/pair", post({ code: "wrong" }))).status, 401);
  assert.equal((await call("/pair", post({ code }, { "content-type": "text/plain" }))).status, 415);
  assert.equal((await call("/pair", post({ code: "x".repeat(1024) }))).status, 413);
  for (const headers of [{ origin: "null" }, { "sec-fetch-site": "cross-site" }, { referer: "https://example.test" }]) {
    const denied = await call("/pair", post({ code }, headers));
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.has("access-control-allow-origin"), false);
  }
  const race = await Promise.all([call("/pair", post({ code })), call("/pair", post({ code }))]);
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 401]);
  const success = race.find((r) => r.ok);
  assert.equal(success.headers.get("cache-control"), "no-store");
  const { token, name } = await success.json();
  assert.match(token, /^[\w-]{43}$/);
  assert.equal(name, "Mac mini");
  const headers = { authorization: `Bearer ${token}` };
  const another = await fixture(t);
  assert.notEqual(another.code, code);
  assert.equal((await another.call("/status", { headers })).status, 401);
  assert.equal((await call("/status", { headers: { ...headers, origin: "https://example.test" } })).status, 403);
  assert.equal((await call("/status", { headers: { authorization: `Bearer ${code}` } })).status, 401);
  const status = await (await call("/status", { headers })).json();
  assert.equal(status.name, name);
  assert.equal(status.model, null);
  assert.equal(status.busy, 0);
  assert.equal(status.slots, 1);
  for (const key of ["cpus", "memoryBytes", "freeBytes", "diskFreeBytes"]) assert.ok(Number.isSafeInteger(status[key]) && status[key] >= 0);
  assert.equal((await call("/v1/models", { headers })).status, 404);
  assert.equal((await call(CHAT, post(question, headers))).status, 404);
  assert.equal((await call("/revoke", { method: "POST", headers })).status, 200);
  assert.equal((await call("/status", { headers })).status, 401);
  assert.equal((await call("/pair", post({ code }))).status, 401);
});

test("unused codes expire after five minutes", async (t) => {
  let now = 10;
  const { code, call } = await fixture(t, null, { now: () => now });
  now += 300_000;
  assert.equal((await call("/pair", post({ code }))).status, 401);
});

test("sort accepts up to 50000 signed int32s and rejects other inputs", async (t) => {
  const auth = await (await fixture(t)).pair();
  const values = Array.from({ length: 50000 }, (_, i) => [2147483647, -2147483648, 0, -2, 12][i % 5]);
  const answer = await auth("/sort", post({ values }));
  assert.deepEqual(await answer.json(), { values: values.sort((a, b) => a - b) });
  for (const bad of [[1.5], [2147483648], [-2147483649], [null], ["1"], 1, [...values, 1]]) {
    assert.equal((await auth("/sort", post({ values: bad }))).status, 400);
  }
  assert.equal((await auth("/sort", { ...post({}), body: "{" })).status, 400);
  assert.equal((await auth("/sort", post({ values: [], command: "unexpected" }))).status, 400);
});

test("one pinned model receives only chat JSON, including tool history, never headers or arbitrary routes", async (t) => {
  const seen = [];
  const auth = await (await fixture(t, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ path: req.url, headers: req.headers, body: JSON.parse(body) });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Set-Cookie": "private=secret" });
    res.end('{"choices":[]}');
  })).pair();
  const listed = await (await auth("/v1/models")).json();
  assert.deepEqual(listed.data.map((m) => m.id), ["default"]);
  const body = {
    ...question, stream: false, reasoning_effort: "low", max_tokens: 12, temperature: 0, parallel_tool_calls: false,
    tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }],
    tool_choice: { type: "function", function: { name: "read" } },
    messages: [
      { role: "system", content: "Summarize." }, { role: "developer", content: [{ type: "text", text: "Be concise." }] },
      ...question.messages, { role: "assistant", content: null, tool_calls: [{ type: "function", id: "call", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call", content: "Ready." },
    ],
  };
  const reply = await auth(CHAT, post(body, { cookie: "session=private", "x-api-key": "secret" }));
  assert.equal(reply.headers.has("set-cookie"), false);
  assert.deepEqual(await reply.json(), { choices: [] });
  assert.equal(seen[0].path, CHAT);
  assert.deepEqual(seen[0].body, body);
  for (const key of ["authorization", "cookie", "x-api-key"]) assert.ok(!(key in seen[0].headers));
  for (const change of [
    { model: "other" }, { model: "/tmp/model" }, { adapter_path: "../model" }, { draft_model: "other" }, { url: "http://example.test" },
    { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "http://example.test" } }] }] },
    { tools: [{ type: "web_search" }] }, { tools: [{ type: "function", function: { name: "read", parameters: { $ref: "file:///tmp" } } }] },
  ]) assert.equal((await auth(CHAT, post({ ...question, ...change }))).status, 400);
  assert.equal((await auth(CHAT + "?url=http://example.test", post(question))).status, 404);
  assert.equal((await auth(CHAT, post({ ...question, extra: "x".repeat(1024 * 1024) }))).status, 413);
  assert.equal(seen.length, 1);
});

test("a cold model can begin listening during the startup window and receives one POST", async (t) => {
  let count = 0;
  const { pair, host } = await fixture(t, (req, res) => {
    count++;
    res.writeHead(200, { "Content-Type": "application/json" }).end('{"choices":[]}');
  });
  const port = host.address().port;
  await once(host.close(), "close");
  const auth = await pair();
  const pending = auth(CHAT, post(question));
  await delay(400);
  const starting = await (await auth("/status")).json();
  assert.equal(starting.busy, 1);
  assert.equal(starting.modelListening, false);
  host.listen(port, "127.0.0.1");
  await once(host, "listening");
  assert.equal((await pending).status, 200);
  assert.equal((await (await auth("/status")).json()).modelListening, true);
  assert.equal(count, 1);
});

test("a missing model returns a safe 503 and releases its slot", { timeout: 10_000 }, async (t) => {
  const { pair, host } = await fixture(t, () => {});
  await once(host.close(), "close");
  const auth = await pair();
  const reply = await auth(CHAT, post(question));
  assert.equal(reply.status, 503);
  assert.deepEqual(await reply.json(), { error: "Local model server unavailable. Check that it has started, then try again." });
  assert.equal((await (await auth("/status")).json()).busy, 0);
});

test("revocation during startup prevents a late POST", async (t) => {
  let count = 0;
  const { pair, host } = await fixture(t, (req, res) => { count++; res.end(); });
  const port = host.address().port;
  await once(host.close(), "close");
  const auth = await pair();
  const pending = assert.rejects(auth(CHAT, post(question)));
  await delay(100);
  assert.equal((await (await auth("/status")).json()).busy, 1);
  assert.equal((await auth("/revoke", post({}))).status, 200);
  await pending;
  host.listen(port, "127.0.0.1");
  await once(host, "listening");
  await delay(350);
  assert.equal(count, 0);
});

test("accepted requests are never replayed after a disconnect or HTTP failure", async (t) => {
  let count = 0;
  const { pair } = await fixture(t, (req, res) => {
    count++;
    if (count === 1) return req.socket.destroy();
    res.writeHead(503).end();
  });
  const auth = await pair();
  for (const attempt of [1, 2]) {
    assert.equal((await auth(CHAT, post(question))).status, 502);
    assert.equal(count, attempt);
  }
});

test("model redirects are neither followed nor sent back to the client", async (t) => {
  const paths = [];
  const auth = await (await fixture(t, (req, res) => {
    paths.push(req.url);
    res.writeHead(307, { location: "/unexpected" }).end();
  })).pair();
  const reply = await auth(CHAT, post(question));
  assert.equal(reply.status, 502);
  assert.equal(reply.headers.has("location"), false);
  assert.deepEqual(paths, [CHAT]);
});

test("a second slot sorts while the first streams through completion", { timeout: 10_000 }, async (t) => {
  let finish;
  const auth = await (await fixture(t, (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: first\n\n");
    finish = () => res.end("data: [DONE]\n\n");
  }, { slots: 2 })).pair();
  const response = await auth(CHAT, post({ ...question, stream: true }));
  const status = await (await auth("/status")).json();
  assert.equal(status.model, "default");
  assert.equal(status.slots, 2);
  assert.equal(status.busy, 1);
  const sorted = await auth("/sort", post({ values: [3, 2, 1] }));
  assert.deepEqual(await sorted.json(), { values: [1, 2, 3] });
  finish();
  assert.equal(await response.text(), "data: first\n\ndata: [DONE]\n\n");
  assert.equal((await (await auth("/status")).json()).busy, 0);
});

test("streaming reserves a slot, disconnect frees it and revocation stops the upstream", { timeout: 10_000 }, async (t) => {
  let closed;
  const auth = await (await fixture(t, (req, res) => {
    closed = once(res, "close");
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: hello\n\n");
  })).pair();
  for (const revoke of [false, true]) {
    const response = await auth(CHAT, post({ ...question, stream: true, stream_options: { include_usage: true } }));
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    const reader = response.body.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), "data: hello\n\n");
    assert.equal((await (await auth("/status")).json()).busy, 1);
    assert.equal((await auth("/sort", post({ values: [1] }))).status, 429);
    if (revoke) {
      assert.equal((await auth("/revoke", post({}))).status, 200);
      await assert.rejects(reader.read());
      assert.equal((await auth("/status")).status, 401);
    } else {
      await reader.cancel();
    }
    await closed;
  }
});
