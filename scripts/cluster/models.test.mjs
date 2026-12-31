import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { createModels } from "./models.mjs";

const host = "127.0.0.1";
const json = (value, headers = {}) => ({ method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(value) });
const answer = (res, content) => res.writeHead(200, { "content-type": "application/json" })
  .end(JSON.stringify({ choices: [{ message: { content } }] }));
const rejected = (operation, status) => assert.rejects(operation, error => error.status === status);

async function listen(t, handle) {
  const server = createServer(handle).listen(0, host);
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  return server;
}

async function machine(t, id, model) {
  const seen = [];
  const upstream = model && await listen(t, async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    seen.push({ url: req.url, headers: req.headers, body });
    const text = body.messages[0].content;
    if (text === "disconnected") return req.socket.destroy();
    if (text === "error") return res.writeHead(503).end("private upstream error");
    if (text === "redirect") return res.writeHead(307, { location: "/forbidden" }).end();
    if (text === "wait") return;
    answer(res, id + " answer");
  });
  const local = model ? { model, port: upstream.address().port, slots: 1 } : null;
  const peer = { remote: async () => { throw new Error("offline"); } };
  const models = createModels({ selfId: id, peerId: id === "A" ? "B" : "A", local, remote: (path, options) => peer.remote(path, options) });
  t.after(() => models.close());
  const routes = [];
  const server = await listen(t, (req, res) => {
    routes.push(req.method + " " + req.url);
    return models.handle(req, res, req.url);
  });
  const url = `http://${host}:${server.address().port}`;
  return { models, seen, upstream, routes, call: (path, options) => fetch(url + path, options), connect(other) { peer.remote = other.call; } };
}

async function pair(t) {
  const a = await machine(t, "A", "alpha:7b");
  const b = await machine(t, "B", "beta");
  a.connect(b);
  b.connect(a);
  return { a, b };
}

test("probes send no prompts, auto uses local, forced peer stays on its approved model", async t => {
  const { a, b } = await pair(t);
  const status = await a.models.tick();
  assert.deepEqual(status.local, { id: "A", model: "alpha:7b", online: true, slots: 1, busy: 0 });
  assert.deepEqual(status.remote, { id: "B", model: "beta", online: true, slots: 1, busy: 0 });
  assert.equal(status.selected, "local");
  assert.ok(Number.isFinite(status.checkedAt));
  assert.deepEqual(b.routes, ["GET /models/status"]);
  assert.equal(a.seen.length + b.seen.length, 0);
  status.remote.model = "forged";
  assert.equal(a.models.status().remote.model, "beta");
  assert.deepEqual(await a.models.chat({ text: "hello" }), { id: "A", model: "alpha:7b", text: "A answer", target: "local" });
  assert.deepEqual(b.routes, ["GET /models/status"]);
  assert.deepEqual(await a.models.chat({ text: "hello", target: "remote" }), { id: "B", model: "beta", text: "B answer", target: "remote" });
  for (const [machine, alias] of [[a, "alpha:7b"], [b, "beta"]]) {
    assert.equal(machine.seen.length, 1);
    const [{ url, headers, body }] = machine.seen;
    assert.equal(url, "/v1/chat/completions");
    assert.equal(headers.authorization, undefined);
    assert.deepEqual(body, { model: alias, stream: false, max_tokens: 2048, messages: [{ role: "user", content: "hello" }] });
  }
  assert.deepEqual(a.routes, []); // The other machine never hands a prompt back.
  assert.doesNotMatch(JSON.stringify(a.models.status()), /token|port|hello|answer/);
});

test("offline local model routes to the other computer, recovers locally and fails closed with neither", async t => {
  const { a, b } = await pair(t);
  const port = a.upstream.address().port;
  await once(a.upstream.close(), "close");
  assert.equal((await a.models.tick()).selected, "remote");
  await rejected(a.models.chat({ text: "local only", target: "local" }), 503);
  assert.equal((await a.models.chat({ text: "remote fallback" })).id, "B");
  assert.equal((await b.models.chat({ text: "still local" })).id, "B");
  assert.equal(b.seen.length, 2);
  await once(b.upstream.close(), "close");
  await rejected(a.models.chat({ text: "no server" }), 503);
  assert.equal(a.models.status().selected, null);
  a.upstream.listen(port, host);
  await once(a.upstream, "listening");
  assert.equal((await a.models.chat({ text: "recovered" })).id, "A");
});

test("no configured local model, unreachable peer and wrong peer identity never dispatch", async t => {
  const a = await machine(t, "A", null);
  await rejected(a.models.chat({ text: "hello" }), 503);
  const impostor = await machine(t, "C", "untrusted");
  a.connect(impostor);
  await rejected(a.models.chat({ text: "hello" }), 503);
  assert.deepEqual(impostor.routes, ["GET /models/status"]);
  assert.equal(impostor.seen.length, 0);
  const b = await machine(t, "B", "beta");
  a.connect(b);
  assert.equal((await a.models.chat({ text: "hello" })).target, "remote");
  await a.models.close();
  await rejected(a.models.chat({ text: "closed" }), 503);
});

test("a busy local model sends only the next request to the peer and cancellation releases the first", async t => {
  const { a, b } = await pair(t);
  const cancel = new AbortController();
  const arrived = once(a.upstream, "request");
  const first = rejected(a.models.chat({ text: "wait" }, cancel.signal), 502);
  await arrived;
  assert.equal(a.models.status().local.busy, 1);
  assert.equal((await a.models.chat({ text: "next" })).target, "remote");
  cancel.abort();
  await first;
  assert.equal(a.models.status().local.busy, 0);
  assert.equal(a.seen.length, 1);
  assert.deepEqual(b.seen.map(item => item.body.messages[0].content), ["next"]);
});

test("no POST replay for disconnect, redirect or HTTP errors on either machine", async t => {
  const { a, b } = await pair(t);
  for (const text of ["disconnected", "error", "redirect"]) await rejected(a.models.chat({ text }), 502);
  assert.equal(a.seen.length, 3);
  assert.equal(b.seen.length, 0);
  await once(a.upstream.close(), "close");
  for (const text of ["disconnected", "error", "redirect"]) await rejected(a.models.chat({ text }), 502);
  assert.equal(a.seen.length, 3);
  assert.equal(b.seen.length, 3);
  assert.equal(b.routes.filter(r => r === "POST /models/chat").length, 3);
});

test("a peer that changes its reply identity or drops the tunnel never causes resubmission", async t => {
  let posts = 0;
  const models = createModels({ selfId: "A", peerId: "B", local: null, remote: async (path, options) => {
    assert.equal(options.redirect, "error");
    if (path === "/models/status") return Response.json({ id: "B", online: true, slots: 1, busy: 0, model: "beta" });
    assert.equal(path, "/models/chat");
    assert.deepEqual(JSON.parse(options.body), { model: "beta", text: "hello" });
    ++posts;
    if (posts === 1) return Response.json({ id: "B", model: "other", text: "ignored" });
    throw new Error("sensitive tunnel details");
  } });
  t.after(() => models.close());
  for (const count of [1, 2]) {
    await assert.rejects(models.chat({ text: "hello" }), error => error.status === 502 && !error.message.includes("sensitive"));
    assert.equal(posts, count);
  }
  await rejected(models.chat({ text: "hello" }, AbortSignal.abort()), 503);
  assert.equal(posts, 2);
});

test("only bounded user text is accepted, never model overrides, tools, files or other routes", async t => {
  for (const model of ["https://example.invalid", "../file", "qwen:cloud", "gpt-cloud"]) {
    assert.throws(() => createModels({ selfId: "A", peerId: "B", local: { model, port: 8080 } }), /model alias/);
  }
  const { a, b } = await pair(t);
  for (const payload of [{ text: "" }, { text: "x".repeat(16385) }, { text: "x", target: "other" }, { text: "x", port: 80 },
    { text: "x", model: "other" }, { text: "x", tools: [] }, { text: { file: "bad" } }]) await rejected(a.models.chat(payload), 400);
  assert.deepEqual(b.routes, []);
  const valid = { model: "beta", text: "test" };
  for (const extra of [{ port: 80 }, { url: "http://example.invalid" }, { target: "remote" }, { tools: [] }, { shell: "x" }]) {
    assert.equal((await b.call("/models/chat", json({ ...valid, ...extra }))).status, 400);
  }
  assert.equal((await b.call("/models/chat", json({ ...valid, model: "other" }))).status, 503);
  assert.equal((await b.call("/models/chat", json(valid, { origin: "null" }))).status, 403);
  assert.equal((await b.call("/models/chat", json(valid, { "content-type": "text/plain" }))).status, 415);
  assert.equal((await b.call("/models/chat", json({ ...valid, text: "x".repeat(120000) }))).status, 413);
  assert.equal((await b.call("/models/v1/chat/completions", json(valid))).status, 404);
  assert.equal(b.seen.length, 0);
});
