import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createAppRelay } from "./app-relay.mjs";
import { makeSecret } from "./core.mjs";
import { identity, rpc, serveRpc } from "./transport.mjs";

const host = "127.0.0.1";
const route = "x-switchyard-computer";
let root, keys;
before(async () => {
  root = await mkdtemp(join(tmpdir(), "sy-app-test-"));
  keys = await Promise.all(["a", "b"].map(name => identity(join(root, name))));
});
after(async () => { if (root) await rm(root, { recursive: true, force: true }); });

const writerHealth = "/rpc/writer_ready";
async function fixture(t, preferred = "local", primary, dedicated = []) {
  const id = randomUUID();
  const nodes = ["A", "B"].map(name => ({
    name, id: randomUUID(), token: makeSecret(), health: 200, probes: 0, seen: [], wire: [],
    ready: "true", writerProbes: 0,
  }));
  t.after(async () => {
    await Promise.all(nodes.map(n => n.relay?.close()));
    for (const n of nodes) for (const server of new Set([n.backend, n.rpc, n.writer])) {
      if (server) { server.close(); server.closeAllConnections(); }
    }
  });
  for (const [i, n] of nodes.entries()) {
    const serve = async (req, res) => {
      assert.equal(req.headers.host, host + ":" + req.socket.localPort);
      for (const key of ["authorization", "cookie", "x-unrelated", "x-switchyard-pair",
        "x-switchyard-method", "x-switchyard-target", "x-forwarded-for", "x-switchyard-primary",
        "x-switchyard-writer-health"]) assert.equal(req.headers[key], undefined);
      if (req.url === writerHealth) {
        assert.equal(req.method, "GET");
        assert.equal(req.socket.localPort, n.config.writerPort);
        n.writerProbes++;
        return res.writeHead(200, { "content-type": "application/json; charset=utf-8" }).end(n.ready);
      }
      if (req.url === "/ready?check=true") {
        n.probes++;
        assert.equal(req.method, "GET");
        if (n.health === "hang") return;
        if (n.health === "short") {
          res.writeHead(200, { "content-length": "100" });
          return res.write("not done", () => res.destroy());
        }
        return res.writeHead(n.health).end();
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      n.seen.push({ method: req.method, url: req.url, headers: req.headers, body, port: req.socket.localPort });
      n.started?.resolve();
      if (n.mode === "wait") return;
      if (n.mode === "drop") return req.socket.destroy();
      if (n.mode === "partial") {
        res.writeHead(200, { "content-length": "800" });
        return res.write("incomplete", () => res.destroy());
      }
      if (n.mode === "redirect") return res.writeHead(307, { location: "/other" }).end();
      if (n.mode === "error") return res.writeHead(503).end("backend unavailable");
      if (n.mode === "oversized") return res.end(Buffer.alloc(8 * 1024 * 1024 + 1));
      res.writeHead(req.method === "POST" ? 201 : 200, {
        "content-type": req.headers["content-type"] ?? "text/plain",
        "set-cookie": "private=backend", "x-secret": "hidden", [route]: "forged",
      });
      res.end(body.length ? body : n.name);
    };
    n.backend = createServer(serve).listen(0, host);
    await once(n.backend, "listening");
    if (dedicated[i]) {
      n.writer = primary[i] === "local" ? n.backend : createServer(serve).listen(0, host);
      if (n.writer !== n.backend) await once(n.writer, "listening");
    }
    n.rpc = await serveRpc(keys[i], 0, async (req, res, pin) => {
      if (n.offline) return req.socket.destroy();
      if (pin !== keys[1 - i].fingerprint || req.headers["x-switchyard-pair"] !== id) return res.writeHead(403).end();
      n.wire.push({ path: req.url, headers: req.headers });
      await n.relay.handle(req, res, req.url);
    });
  }
  for (const [i, n] of nodes.entries()) {
    const other = nodes[1 - i];
    n.pair = { id, epoch: randomUUID(), pin: keys[1 - i].fingerprint, device: { id: other.id } };
    n.link = {
      current: () => n.pair,
      status: () => ({ paused: n.paused, peer: { id: other.id, paused: other.paused } }),
    };
    n.remote = (path, options) => rpc(keys[i], other.rpc.address().port, keys[1 - i].fingerprint, path, {
      ...options, headers: { ...options.headers, "x-switchyard-pair": id },
    });
    n.config = { id: "example", port: 0, backendPort: n.backend.address().port, health: "/ready?check=true", token: n.token,
      preferred: primary?.[i] ?? preferred, synchronous: !!primary,
      ...(n.writer && { writerPort: n.writer.address().port, writerHealth }) };
    n.relay = createAppRelay({ pair: n.pair, link: n.link, remote: n.remote, apps: [n.config] });
    [n.port] = await n.relay.ready;
    n.call = (path, options = {}) => fetch("http://" + host + ":" + n.port + path, {
      redirect: "error", ...options, headers: { authorization: "Bearer " + n.token, ...options.headers },
    });
  }
  return nodes;
}

test("only fixed local mappings and authenticated non-browser requests reach an enrolled app", async t => {
  const [a, b] = await fixture(t);
  for (const change of [{ id: "../app" }, { port: -1 }, { health: "https://invalid.example/" },
    { backendPort: 0 }, { health: "//elsewhere" }, { token: "weak" }, { preferred: "any" }]) {
    assert.throws(() => createAppRelay({ ...a, apps: [{ ...a.config, ...change }] }));
  }
  assert.throws(() => createAppRelay({ ...a, apps: [a.config, a.config] }));
  assert.equal((await a.call("/", { headers: { authorization: "" } })).status, 401);
  assert.equal((await a.call("/", { headers: { authorization: "Bearer " + b.token } })).status, 401);
  assert.equal((await a.call("/", { headers: { origin: "null" } })).status, 403);
  assert.equal((await a.call("/", { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await a.call("//elsewhere")).status, 400);
  assert.equal((await a.remote("/apps/unknown/health", { method: "GET" })).status, 404);
  for (const path of ["//elsewhere", "/x%0d%0a", "http://elsewhere/"]) {
    assert.equal((await a.remote("/apps/example/request", { method: "POST",
      headers: { "x-switchyard-method": "GET", "x-switchyard-target": path } })).status, 400);
  }
  assert.equal(a.probes + b.probes, 0);
  assert.ok(!JSON.stringify(a.relay.status()).includes(a.token));
});

test("fresh health determines routing, preserving bytes, exact query, type and idempotency key only", async t => {
  const [a, b] = await fixture(t);
  await a.relay.tick();
  assert.equal(a.relay.status()[0].selected, "local");
  a.health = 503;
  const path = "/v1/doc%20upload?next=https%3A%2F%2Fexample.org&tag=1&tag=2";
  const raw = Buffer.from([0, 97, 0xff, 0xf1]);
  const reply = await a.call(path, { method: "POST", body: raw, headers: {
    "content-type": "application/octet-stream", "idempotency-key": "fixture-key",
    cookie: "private=client", "x-unrelated": "omit", "x-forwarded-for": "ignore",
  } });
  assert.equal(reply.status, 201);
  assert.equal(reply.headers.get(route), "remote");
  assert.equal(reply.headers.get("content-type"), "application/octet-stream");
  assert.equal(reply.headers.get("set-cookie"), null);
  assert.equal(reply.headers.get("x-secret"), null);
  assert.deepEqual(Buffer.from(await reply.arrayBuffer()), raw);
  assert.equal(a.seen.length, 0);
  assert.equal(b.seen.length, 1);
  assert.equal(b.seen[0].url, path);
  assert.equal(b.seen[0].headers["idempotency-key"], "fixture-key");
  assert.ok(!JSON.stringify(b.wire).includes(a.token));
  assert.ok(!JSON.stringify(b.wire).includes("private=client"));
  assert.equal(a.relay.status()[0].selected, "remote");
  a.health = 200;
  const json = await a.call("/data", { method: "PUT", headers: { "content-type": "application/json" }, body: '{"number":3}' });
  assert.equal(json.headers.get(route), "local");
  assert.deepEqual(await json.json(), { number: 3 });
  a.health = b.health = 503;
  assert.equal((await a.call("/data", { method: "DELETE" })).status, 503);
  assert.equal(a.seen.length + b.seen.length, 2);
  assert.equal(a.relay.status()[0].selected, null);
});

test("only bodyless reads can retry before any bytes have reached the caller", async t => {
  const [a, b] = await fixture(t, "remote");
  for (const failure of ["drop", "partial", "error", "redirect", "oversized"]) {
    b.mode = failure;
    const result = await a.call("/read");
    assert.equal(result.headers.get(route), "local");
    assert.equal(await result.text(), "A");
  }
  assert.equal(b.seen.length, 5);
  b.mode = "drop";
  const head = await a.call("/read", { method: "HEAD" });
  assert.equal(head.headers.get(route), "local");
  assert.equal(await head.text(), "");
  assert.equal(b.seen.at(-1).method, "HEAD");
  assert.equal(a.seen.at(-1).method, "HEAD");
  const req = request({ host, port: a.port, method: "GET", path: "/read",
    headers: { authorization: "Bearer " + a.token, "content-length": "1" } });
  const response = once(req, "response");
  req.end("x");
  const [denied] = await response;
  denied.resume();
  assert.equal(denied.statusCode, 400);
  assert.equal(b.seen.length, 6);
});

test("neither side replays ambiguous writes, even with an idempotency key", async t => {
  for (const preference of ["local", "remote"]) {
    const [a, b] = await fixture(t, preference);
    const [target, other] = preference === "local" ? [a, b] : [b, a];
    target.mode = "drop";
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const answer = await a.call("/write", { method, body: "payload", headers: { "idempotency-key": "abc" } });
      assert.equal(answer.status, 502);
      assert.equal(answer.headers.get(route), preference);
      assert.match((await answer.json()).error, /not retried/);
    }
    target.mode = "error";
    const result = await a.call("/write", { method: "POST", body: "single attempt" });
    assert.equal(result.status, 503);
    assert.equal(result.headers.get(route), preference);
    assert.equal(target.seen.length, 6);
    assert.equal(other.seen.length, 0);
  }
});

test("pause, interrupt and a replaced pair prevent use of a stale endpoint", async t => {
  const [a, b] = await fixture(t);
  b.paused = true;
  assert.equal((await a.call("/x")).status, 423);
  b.paused = false;
  a.mode = "wait";
  a.started = Promise.withResolvers();
  const pending = a.call("/x");
  await a.started.promise;
  a.paused = true;
  a.relay.interrupt();
  assert.equal((await pending).status, 423);
  assert.equal(b.seen.length, 0);
  a.paused = false;
  a.pair = { ...a.pair, epoch: randomUUID() };
  assert.equal(a.relay.status()[0].enabled, false);
  assert.equal((await a.call("/x")).status, 423);
  assert.equal((await b.remote("/apps/example/health", { method: "GET" })).status, 423);
});

test("failed health probes time out, and oversized uploads never reach a backend", { timeout: 10000 }, async t => {
  const [a, b] = await fixture(t);
  const req = request({ host, port: a.port, method: "POST", path: "/upload",
    headers: { authorization: "Bearer " + a.token, "content-length": 2 * 1024 * 1024 + 1 } });
  const response = once(req, "response");
  req.flushHeaders();
  const [denied] = await response;
  denied.resume();
  req.destroy();
  assert.equal(denied.statusCode, 413);
  assert.equal(a.seen.length + b.seen.length, 0);
  a.health = "short";
  assert.equal((await a.call("/update", { method: "PATCH", body: "change" })).headers.get(route), "remote");
  a.health = "hang";
  const safe = await a.call("/write", { method: "POST", body: "once" });
  assert.equal(safe.headers.get(route), "remote");
  assert.equal(a.seen.length, 0);
  assert.deepEqual(b.seen.map(s => s.method), ["PATCH", "POST"]);
});

test("an occupied port or immediate unlink closes every listener, including startup in progress", async t => {
  const [a] = await fixture(t);
  const one = { ...a.config, id: "one" };
  const two = { ...a.config, id: "two", port: a.port };
  const partial = createAppRelay({ ...a, apps: [one, two] });
  await assert.rejects(partial.ready, { code: "EADDRINUSE" });
  assert.ok(partial.status().every(view => view.port === null && !view.enabled));
  const interrupted = createAppRelay({ ...a, apps: [one] });
  const closing = interrupted.close();
  await Promise.all([closing, interrupted.ready]);
  assert.equal(interrupted.status()[0].port, null);
});

test("synchronous writes use the same primary from either host and stop if either backend fails", async t => {
  const [a, b] = await fixture(t, "local", ["local", "remote"]);
  const write = node => node.call("/save", { method: "POST", body: "mutation" });
  assert.equal((await write(a)).headers.get(route), "local");
  const probes = b.probes;
  assert.equal((await write(b)).headers.get(route), "remote");
  assert.equal(b.probes, probes + 1, "the primary never calls back to check the standby recursively");
  assert.equal(a.seen.length, 2);
  assert.equal(b.seen.length, 0);
  assert.equal(a.seen[1].headers["x-switchyard-standby-checked"], undefined);
  for (const unavailable of [a, b]) {
    unavailable.health = 503;
    for (const node of [a, b]) {
      const blocked = await write(node);
      assert.equal(blocked.status, 503);
      assert.match((await blocked.json()).error, /primary/);
      const read = await node.call("/read");
      assert.equal(await read.text(), unavailable === a ? "B" : "A");
    }
    unavailable.health = 200;
  }
  assert.equal((await write(b)).status, 201);
  const writes = node => node.seen.filter(entry => entry.method === "POST");
  assert.equal(writes(a).length, 3);
  assert.equal(writes(b).length, 0);
});

test("the peer enforces its own write role, even if a requester claims a successful check", async t => {
  const [a, b] = await fixture(t, "local", ["local", "remote"]);
  const headers = { "x-switchyard-method": "PATCH", "x-switchyard-target": "/save" };
  const method = "POST", body = "never send";
  const remote = "/apps/example/request";
  assert.equal((await a.remote(remote, { method, body, headers: { ...headers, "x-switchyard-standby-checked": "1" } })).status, 503);
  assert.equal((await b.remote(remote, { method, body, headers })).status, 503);
  assert.equal(a.seen.length + b.seen.length, 0);
  const split = await fixture(t, "local", ["local", "local"]);
  for (const node of split) {
    assert.equal((await node.call("/save", { method: "DELETE" })).status, 503);
    assert.equal(node.seen.length, 0);
  }
});

const dedicated = t => fixture(t, "local", ["local", "remote"], [true, true]);
const save = node => node.call("/records?kind=example", { method: "POST", body: "one write" });
const writerView = node => {
  const [{ writable, writer }] = node.relay.status();
  return { writable, writer };
};

test("writer health is independent of read availability, and a stopped primary HTTP app leaves one route to the same database", async t => {
  const [a, b] = await dedicated(t);
  a.health = b.health = 503;
  assert.deepEqual(writerView(a), { writable: false, writer: null });
  const tick = async () => Promise.all([a.relay.tick(), b.relay.tick()]);
  await tick();
  assert.equal(a.relay.status()[0].selected, null);
  assert.deepEqual(writerView(a), { writable: true, writer: "local" });
  assert.deepEqual(writerView(b), { writable: true, writer: "remote" });
  assert.equal((await save(a)).headers.get(route), "local");
  assert.equal((await save(b)).headers.get(route), "remote");
  assert.equal(a.seen.length, 2);
  assert.equal(b.seen.length, 0);
  const closed = once(a.backend, "close");
  a.backend.close();
  await closed;
  await tick();
  assert.deepEqual(writerView(a), { writable: true, writer: "remote" });
  assert.deepEqual(writerView(b), { writable: true, writer: "local" });
  assert.equal((await save(a)).headers.get(route), "remote");
  assert.equal((await save(b)).headers.get(route), "local");
  assert.equal(b.seen.length, 2);
  assert.ok(b.seen.every(r => r.port === b.config.writerPort && r.port !== b.config.backendPort));
  b.health = 200;
  await a.call("/records");
  assert.equal(b.seen.at(-1).port, b.config.backendPort);
  b.ready = "false";
  await tick();
  assert.deepEqual(writerView(a), { writable: false, writer: null });
  assert.deepEqual(writerView(b), { writable: false, writer: null });
  assert.equal((await save(a)).status, 503);
  assert.equal((await save(b)).status, 503);
  assert.equal(b.seen.length, 3);
});

test("writer probes require JSON true and authenticated, live agreement, never a cached success", async t => {
  const [a, b] = await dedicated(t);
  await a.relay.tick();
  assert.equal(writerView(a).writable, true);
  for (const value of ["false", '"true"', '{"ok":true}', "1", "invalid"]) {
    a.ready = b.ready = value;
    assert.equal((await save(a)).status, 503);
    assert.deepEqual(writerView(a), { writable: false, writer: null });
  }
  a.ready = b.ready = "true";
  await a.relay.tick();
  assert.equal(writerView(a).writable, true);
  b.offline = true;
  assert.equal((await save(a)).status, 503);
  await a.relay.tick();
  assert.deepEqual(writerView(a), { writable: false, writer: null });
  assert.equal(a.seen.length + b.seen.length, 0);
  b.offline = false;
  assert.equal((await save(a)).status, 201);
  a.paused = true;
  assert.deepEqual(writerView(a), { writable: false, writer: null });
});

test("dedicated writers reject mismatched roles, enrollment and peer-supplied readiness routes", async t => {
  const [a, b] = await dedicated(t);
  for (const change of [{ synchronous: false }, { writerPort: 0 }, { writerPort: b.config.backendPort },
    { writerHealth: "/ready" }, { writerHealth: undefined }, { writerPort: undefined }]) {
    assert.throws(() => createAppRelay({ ...b, apps: [{ ...b.config, ...change }] }));
  }
  const headers = { "x-switchyard-method": "POST", "x-switchyard-target": "/records",
    "x-switchyard-primary": "local", "x-switchyard-writer-health": "/ready" };
  assert.equal((await a.remote("/apps/example/request", { method: "POST", headers, body: "data" })).status, 503);
  assert.equal(b.writerProbes, 0);
  for (const pair of [await fixture(t, "local", ["local", "local"], [true, true]),
    await fixture(t, "local", ["local", "remote"], [false, true])]) {
    for (const node of pair) assert.equal((await save(node)).status, 503);
    assert.equal(pair[0].seen.length + pair[1].seen.length, 0);
  }
});

test("a dedicated writer that fails after dispatch never falls through to a second write", async t => {
  const [a, b] = await dedicated(t);
  a.mode = "drop";
  for (const node of [a, b]) {
    const reply = await save(node);
    assert.equal(reply.status, 502);
    assert.equal(writerView(node).writable, false);
  }
  assert.equal(a.seen.length, 2);
  assert.equal(b.seen.length, 0);
  a.ready = "false";
  b.mode = "error";
  const failed = await save(a);
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get(route), "remote");
  assert.deepEqual(writerView(a), { writable: false, writer: null });
  assert.equal(b.seen.length, 1);
  assert.equal(b.seen[0].port, b.config.writerPort);
});
