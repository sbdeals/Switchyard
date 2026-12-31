import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { get } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, before, test } from "node:test";
import { identity, rpc, serveRpc } from "./transport.mjs";

let root, client, server;
before(async () => {
  root = await mkdtemp(join(tmpdir(), "switchyard-rpc-"));
  [client, server] = await Promise.all(["client", "server"].map(name => identity(join(root, name))));
});
after(async () => { if (root) await rm(root, { recursive: true, force: true }); });

async function listen(t, handle) {
  const listener = await serveRpc(server, 0, handle);
  t.after(() => {
    listener.close();
    listener.closeAllConnections();
  });
  assert.equal(listener.address().address, "127.0.0.1");
  return listener.address().port;
}

test("per-machine localhost identity survives restart and refuses a damaged private key", async () => {
  const dir = join(root, "client");
  assert.deepEqual(await identity(dir), client);
  assert.notEqual(client.fingerprint, server.fingerprint);
  assert.match(client.fingerprint, /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  assert.equal(new X509Certificate(client.cert).checkHost("localhost"), "localhost");
  if (process.platform !== "win32") {
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    assert.equal((await stat(join(dir, "identity", "key.pem"))).mode & 0o777, 0o600);
  }
  const other = join(root, "other");
  const [a, b] = await Promise.all([identity(other), identity(other)]);
  assert.equal(a.fingerprint, b.fingerprint);
  await writeFile(join(other, "identity", "key.pem"), client.key);
  await assert.rejects(identity(other), /do not match/);
});

test("first pairing and all subsequent requests carry both fingerprints", async (t) => {
  const seen = [];
  const port = await listen(t, async (req, res, fingerprint) => {
    let text = "";
    for await (const part of req) text += part;
    seen.push([fingerprint, req.method, req.url, text]);
    if (fingerprint !== client.fingerprint) return res.writeHead(403).end();
    if (req.url === "/ready") return res.writeHead(204).end();
    res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ code: req.headers["x-test"] }));
  });
  const pair = await rpc(client, port, null, "/pair/request", {
    method: "POST", headers: new Headers({ "x-test": "local" }), body: "test code",
  });
  assert.ok(pair instanceof Response);
  assert.equal(pair.status, 201);
  assert.equal(pair.peerFingerprint, server.fingerprint);
  assert.deepEqual(await pair.json(), { code: "local" });
  const ready = await rpc(client, port, pair.peerFingerprint, "/ready");
  assert.equal(ready.status, 204);
  assert.equal(ready.body, null);
  const denied = await rpc(server, port, server.fingerprint, "/status");
  assert.equal(denied.status, 403);
  await denied.text();
  assert.deepEqual(seen, [
    [client.fingerprint, "POST", "/pair/request", "test code"],
    [client.fingerprint, "GET", "/ready", ""],
    [server.fingerprint, "GET", "/status", ""],
  ]);
});

test("no certificate, invalid first contact, wrong server or stale pin cannot reach the handler", async (t) => {
  let requests = 0, reads = 0;
  const port = await listen(t, (req, res) => { requests++; res.end(); });
  await assert.rejects(new Promise((resolve, reject) => {
    get({ host: "127.0.0.1", port, path: "/pair/request", agent: false, rejectUnauthorized: false }, resolve)
      .on("error", reject);
  }));
  for (const path of ["/status", "/pair/request?x=1", "/pair/request/", "//localhost", "/pair/request\r\n"]) {
    await assert.rejects(rpc(client, port, null, path));
  }
  for (const expected of [undefined, "", false, client.fingerprint]) {
    await assert.rejects(rpc(client, port, expected, "/pair/request", {
      method: "POST", headers: { expect: "100-continue" }, body: "must not be delivered",
    }), /fingerprint/);
  }
  const body = new Readable({ read() { reads++; this.push(null); } });
  await assert.rejects(rpc(client, port, client.fingerprint, "/upload", { body, duplex: "half" }), /mismatch/);
  await assert.rejects(rpc({}, port, server.fingerprint, "/upload"), /certificate/);
  assert.deepEqual({ requests, reads }, { requests: 0, reads: 0 });
  body.destroy();
});

test("streams a large upload before EOF, passes binary data and never follows redirects", { timeout: 20_000 }, async (t) => {
  const first = Promise.withResolvers();
  const paths = [];
  const port = await listen(t, async (req, res) => {
    paths.push(req.url);
    if (req.url === "/redirect") return res.writeHead(307, { location: "/unexpected" }).end("again");
    const hash = createHash("sha256");
    for await (const chunk of req) {
      first.resolve();
      hash.update(chunk);
    }
    res.end(hash.digest("hex"));
  });
  const hash = createHash("sha256");
  async function* bytes() {
    for (let i = 0; i < 256; i++) {
      if (i === 1) await first.promise;
      const part = Buffer.alloc(64 * 1024, i);
      hash.update(part);
      yield part;
    }
  }
  const result = await rpc(client, port, server.fingerprint, "/upload", {
    method: "PUT", body: Readable.from(bytes()), duplex: "half", headers: { "content-length": String(16 * 1024 * 1024) },
  });
  assert.equal(await result.text(), hash.digest("hex"));
  const tiny = new Uint8Array([0, 255, 1]);
  const binary = await rpc(client, port, server.fingerprint, "/bytes", { method: "POST", body: tiny });
  assert.equal(await binary.text(), createHash("sha256").update(tiny).digest("hex"));
  const web = await rpc(client, port, server.fingerprint, "/web", { body: new Blob([tiny]).stream(), duplex: "half" });
  assert.equal(await web.text(), createHash("sha256").update(tiny).digest("hex"));
  await assert.rejects(rpc(client, port, server.fingerprint, "/redirect", { redirect: "follow" }), /redirect/);
  assert.deepEqual(paths, ["/upload", "/bytes", "/web", "/redirect"]);
});

test("cancellation closes the handshake, upload and open reply", { timeout: 10_000 }, async (t) => {
  const idle = createServer(socket => socket.resume()).listen(0, "127.0.0.1");
  await once(idle, "listening");
  t.after(() => idle.close());
  await assert.rejects(rpc(client, idle.address().port, server.fingerprint, "/upload", {
    method: "PUT", duplex: "half", body: createReadStream(join(root, "missing.snapshot")),
  }), { code: "ENOENT" });
  await assert.rejects(rpc(client, idle.address().port, server.fingerprint, "/slow", { timeoutMs: 100 }), { name: "TimeoutError" });
  const abortUpload = new AbortController();
  const port = await listen(t, async (req, res) => {
    if (req.url === "/upload") {
      req.once("data", () => abortUpload.abort());
      return;
    }
    res.write("partial");
  });
  const body = new Readable({ read() { this.push(Buffer.alloc(8192)); } });
  await assert.rejects(rpc(client, port, server.fingerprint, "/upload", {
    method: "POST", body, duplex: "half", signal: abortUpload.signal,
  }), { name: "AbortError" });
  assert.ok(body.destroyed);
  const stop = new AbortController();
  const result = await rpc(client, port, server.fingerprint, "/partial", { signal: stop.signal });
  const reader = result.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "partial");
  stop.abort();
  await assert.rejects(reader.read());
});
