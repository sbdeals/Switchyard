import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, before, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { checkDevice, json, problem } from "./core.mjs";
import { createLink, tunnel } from "./link.mjs";
import { createSession } from "./session.mjs";
import { identity, rpc, serveRpc } from "./transport.mjs";

let scratch, keys;
before(async () => {
  scratch = await mkdtemp(join(tmpdir(), "switchyard-link-"));
  keys = await Promise.all(["left", "right", "replacement"].map(name => identity(join(scratch, name))));
});
after(async () => { if (scratch) await rm(scratch, { recursive: true, force: true }); });

const rejected = (op, status) => assert.rejects(op, error => error.status === status);
const denied = (op, status) => assert.throws(op, error => error.status === status);
const post = (data) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });

// Only the SSH connection is simulated. The two independent loopback listeners,
// TLS certificates, HTTP requests, validation and local pair files are real.
async function fixture(t) {
  let clock = Date.now();
  async function machine(index, name, connectTo) {
    const root = await mkdtemp(join(scratch, "state-"));
    const node = {
      root, key: keys[index], online: true, requests: [],
      device: { id: randomUUID(), name, slots: 2, connectTo, key: "session-secret", projects: ["private-project"] },
      async listen() {
        node.server = await serveRpc(node.key, 0, async (req, res, pin) => {
          if (!node.online) return req.socket.destroy();
          node.requests.push(req.url);
          try {
            if (req.url.startsWith("/pair/")) return await node.link.handle(req, res, pin, req.url);
            const pair = node.link.authorize(pin, req.headers["x-switchyard-pair"]);
            if (req.url === "/fixture/stream") return res.write("in progress");
            return json(res, { id: pair.device.id });
          } catch (error) { problem(res, error); }
        });
        node.port = node.server.address().port;
        assert.equal(node.server.address().address, "127.0.0.1");
      },
      restart(other) {
        node.link?.close();
        node.connection = {
          wanted: false, verified: 0, trouble: "",
          tick(wanted) { this.wanted = wanted; },
          ready: signal => signal,
          connected() { this.verified++; },
          close() { this.wanted = false; },
        };
        node.link = createLink({ root, device: node.device, identity: node.key, forward: other.port, connection: node.connection, now: () => clock });
      },
      async stop() {
        node.link?.close();
        const done = new Promise(resolve => node.server.close(resolve));
        node.server.closeAllConnections();
        await done;
      },
      async request(key, path, data) {
        const reply = await rpc(key, node.port, path === "/pair/request" ? null : node.key.fingerprint, path, post(data));
        return { status: reply.status, data: await reply.json() };
      },
      file() { return readFile(join(root, "pair.json"), "utf8"); },
    };
    await node.listen();
    t.after(() => node.stop());
    return node;
  }
  const left = await machine(0, "Office", "");
  const right = await machine(1, "Laptop", "fixture");
  const restart = () => { left.restart(right); right.restart(left); };
  restart();
  const pair = async () => {
    const invite = left.link.begin();
    await right.link.pair(invite.code);
    left.link.approve();
    await right.link.tick();
    await left.link.tick();
    await right.link.tick();
    assert.equal(left.link.status().peer.online, true);
    assert.equal(right.link.status().peer.online, true);
    return left.link.current().id;
  };
  return { left, right, pair, restart, advance: ms => { clock += ms; } };
}

// Keep the real TLS listener on the forward port. A simulated ssh process
// either owns that forward after setup or fails because it is already busy.
function withTunnel(left, right) {
  const children = [];
  const connection = tunnel({
    alias: right.device.connectTo, forward: left.port, port: right.port, announce: true,
    spawnSsh(_exe, args, { stdio }) {
      assert.ok(args.includes("ExitOnForwardFailure=yes"));
      assert.ok(args.includes("ClearAllForwardings=no"));
      assert.equal(stdio[1], "pipe");
      const marker = /^echo (switchyard-ready-[\da-f-]+) && cat >\/dev\/null$/.exec(args.at(-1))?.[1];
      assert.ok(marker);
      const child = Object.assign(new EventEmitter(), {
        marker, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null,
        exit(code) {
          if (child.exitCode !== null) return;
          child.exitCode = code;
          child.emit("exit", code);
          setImmediate(() => child.emit("close", code));
        },
      });
      child.stdin.once("finish", () => child.exit(0));
      children.push(child);
      return child;
    },
  });
  right.link.close();
  right.link = createLink({ root: right.root, device: right.device, identity: right.key, forward: left.port, connection });
  return { children, connection };
}

test("blocked SSH forwarding sends no pairing request to a listener already on the port", { timeout: 4000 }, async t => {
  const { left, right } = await fixture(t);
  const { children } = withTunnel(left, right);
  let connections = 0;
  left.server.on("connection", () => connections++);
  const failed = rejected(right.link.pair(left.link.begin().code), 503);
  const [child] = children;
  child.stderr.write("Could not request local forwarding. Cannot listen to port.\n");
  await wait(60);
  child.exit(255);
  await failed;
  assert.equal(connections, 0);
  assert.deepEqual(left.requests, []);
  assert.equal(left.link.status().pending, undefined);
  assert.equal(right.link.status().requesting, undefined);
});

test("only the current child can signal readiness, even across split stdout lines", { timeout: 4000 }, async t => {
  const { left, right } = await fixture(t);
  const { children, connection } = withTunnel(left, right);
  connection.tick(true);
  connection.tick(false);
  const attempt = right.link.pair(left.link.begin().code);
  const [old, current] = children;
  old.stdout.write(old.marker + "\n");
  current.stdout.write("ready\n" + old.marker + "\n" + current.marker.slice(0, 12));
  await wait(60);
  assert.deepEqual(left.requests, []);
  current.stdout.write(current.marker.slice(12) + "\r\n");
  await attempt;
  assert.deepEqual(left.requests, ["/pair/request"]);
  assert.equal(left.link.status().pending.name, "Laptop");
});

test("exit revokes an acknowledgement before dispatch, without waiting for stdio close", { timeout: 4000 }, async t => {
  const { left, right } = await fixture(t);
  const { children } = withTunnel(left, right);
  const failed = rejected(right.link.pair(left.link.begin().code), 503);
  const [child] = children;
  child.stdout.write(child.marker + "\n");
  child.exit(255);
  await failed;
  assert.deepEqual(left.requests, []);
});

test("a dropped tunnel cannot retry the pairing code through a replacement listener", { timeout: 4000 }, async t => {
  const { left, right } = await fixture(t);
  const { children } = withTunnel(left, right);
  left.online = false;
  const connected = Promise.withResolvers();
  left.server.once("secureConnection", () => connected.resolve());
  const failed = rejected(right.link.pair(left.link.begin().code), 503);
  const [child] = children;
  child.stdout.write(child.marker + "\n");
  await connected.promise;
  await wait(60);
  child.exit(255);
  left.online = true;
  await failed;
  assert.deepEqual(left.requests, []);
  assert.equal(right.link.status().requesting, undefined);
});

test("one request, explicit approval and polling establish a durable two-way link", async t => {
  const { left, right, restart, advance } = await fixture(t);
  const { code } = left.link.begin();
  assert.match(code, /^\d{8}$/);
  await right.link.pair(code);
  assert.deepEqual(left.link.status().pending, { name: "Laptop", code });
  assert.equal(right.link.status().requesting.name, "Office");
  await right.link.tick();
  assert.equal(right.link.current(), undefined);
  assert.equal(left.link.current(), undefined);
  denied(() => left.link.begin(), 409);
  const { request } = JSON.parse(await right.file());
  assert.equal(request.pin, left.key.fingerprint);
  left.link.approve();
  denied(() => left.link.approve(), 409);
  assert.equal(left.link.status().invite, undefined);
  // Even a restart between approval and the next poll must not lose the link.
  restart();
  await right.link.tick();
  assert.equal(right.link.current().id, request.id);
  assert.equal(left.link.current().id, request.id);
  assert.equal(left.link.current().pin, right.key.fingerprint);
  const epoch = left.link.current().epoch;
  assert.ok(epoch && epoch !== right.link.current().epoch);
  await left.link.tick();
  for (const node of [left, right]) {
    const status = node.link.status();
    assert.ok(status.peer.online && status.peer.cpus > 0 && status.peer.memoryBytes > 0);
    assert.doesNotMatch((await node.file()) + JSON.stringify(status), /session-secret|private-project|PRIVATE KEY|"code"/);
    assert.ok(node.connection.verified > 0);
  }
  const reply = await right.link.remoteFor(request.id)("/fixture", { headers: { "x-switchyard-pair": "wrong" } });
  assert.deepEqual(await reply.json(), { id: right.device.id });
  advance(6501);
  assert.equal(left.link.status().peer.online, false);
  await right.link.tick();
  assert.equal(left.link.status().peer.online, true);
  restart();
  assert.equal(left.link.current().epoch, epoch);
});

test("single-use code binds to one request and one certificate, including after approval", async t => {
  const { left, right } = await fixture(t);
  const { code } = left.link.begin();
  await right.link.pair(code);
  const { request } = JSON.parse(await right.file());
  const data = { code, id: request.id, device: checkDevice(right.device) };
  // Idempotent delivery after a lost reply cannot open a second pending link.
  assert.equal((await left.request(right.key, "/pair/request", data)).status, 200);
  assert.equal((await left.request(keys[2], "/pair/request", data)).status, 409);
  assert.equal((await left.request(right.key, "/pair/request", { ...data, id: randomUUID() })).status, 409);
  left.link.approve();
  assert.equal((await left.request(right.key, "/pair/request", data)).status, 403);
  for (const path of ["/pair/confirm", "/pair/revoke", "/pair/ping"]) {
    assert.equal((await left.request(keys[2], path, { id: request.id, device: right.device })).status, 403);
  }
  assert.equal((await left.request(right.key, "/pair/revoke", { id: randomUUID() })).status, 403);
  assert.equal(left.link.current().id, request.id);
  const spoof = await rpc(keys[2], left.port, left.key.fingerprint, "/fixture", { headers: { "x-switchyard-pair": request.id } });
  assert.equal(spoof.status, 403);
  await spoof.text();
});

test("expired, cancelled and rate-limited codes cannot approve a connection", async t => {
  const { left, right, advance } = await fixture(t);
  const expired = left.link.begin();
  advance(300000);
  await rejected(right.link.pair(expired.code), 409);
  const pending = left.link.begin();
  await right.link.pair(pending.code);
  advance(300000);
  denied(() => left.link.approve(), 409);
  await right.link.tick();
  assert.equal(right.link.status().requesting, undefined);
  const cancelled = left.link.begin();
  await right.link.pair(cancelled.code);
  await right.link.cancel();
  denied(() => left.link.approve(), 409);
  await rejected(right.link.pair(cancelled.code), 409);
  const valid = left.link.begin();
  for (let attempt = 0; attempt < 5; attempt++) await rejected(right.link.pair("00000000"), 409);
  await rejected(right.link.pair(valid.code), 409);
  denied(() => left.link.begin(), 429);
  advance(60000);
  assert.match(left.link.begin().code, /^\d{8}$/);
});

test("an approval completed on time survives a missed confirmation and a long offline restart", async t => {
  const { left, right, advance, restart } = await fixture(t);
  const { code } = left.link.begin();
  await right.link.pair(code);
  left.link.approve();
  const approved = left.link.current().id;
  left.online = false;
  await right.link.tick();
  advance(360000);
  restart();
  left.online = true;
  await right.link.tick();
  assert.equal(right.link.current()?.id, approved);
  await left.link.tick();
  assert.equal(right.link.status().peer.online, true);
});

test("pause survives restart, disables both senders after a ping and resume restores sharing", async t => {
  const { left, right, pair, restart } = await fixture(t);
  const id = await pair();
  const send = left.link.remoteFor(id);
  const reader = (await send("/fixture/stream")).body.getReader();
  assert.equal((await reader.read()).done, false);
  left.link.pause(true);
  await assert.rejects(reader.read());
  await rejected(send("/fixture"), 423);
  await right.link.tick();
  assert.equal(right.link.status().peer.paused, true);
  await rejected(right.link.remoteFor(id)("/fixture"), 423);
  restart();
  assert.equal(left.link.status().paused, true);
  await rejected(left.link.remoteFor(id)("/fixture"), 423);
  left.link.pause(false);
  await left.link.tick();
  assert.equal(right.link.status().peer.paused, false);
  assert.equal((await (await right.link.remoteFor(id)("/fixture")).json()).id, right.device.id);
  await rejected(send("/fixture"), 423);
});

test("offline unlink blocks old senders immediately and revocation survives restart", async t => {
  const { left, right, pair, restart } = await fixture(t);
  const id = await pair();
  const send = left.link.remoteFor(id);
  right.online = false;
  await left.link.unlink();
  await rejected(send("/fixture"), 423);
  assert.equal(left.link.current(), undefined);
  assert.equal(right.link.current().id, id);
  restart();
  right.online = true;
  const spoof = await left.request(keys[2], "/pair/ping", { id });
  assert.equal(spoof.status, 403);
  await right.link.tick();
  assert.equal(right.link.current(), undefined);
  restart();
  assert.equal(left.link.status().peer, null);
  assert.equal(right.link.status().peer, null);
});

test("the initiating computer reopens its tunnel to deliver an offline revocation", async t => {
  const { left, right, pair, restart, advance } = await fixture(t);
  const id = await pair();
  left.online = false;
  await right.link.unlink();
  assert.equal(right.link.current(), undefined);
  restart();
  await right.link.tick();
  assert.equal(right.connection.wanted, true);
  assert.equal(left.link.current().id, id);
  left.online = true;
  advance(10001);
  await right.link.tick();
  assert.equal(left.link.current(), undefined);
  await right.link.tick();
  assert.equal(right.connection.wanted, false);
});

test("a retained sender cannot use a new approval with a reused request ID", async t => {
  const { left, right, pair } = await fixture(t);
  const id = await pair();
  const old = left.link.current();
  const send = left.link.remoteFor(id);
  await left.link.unlink();
  const { code } = left.link.begin();
  const requested = await left.request(right.key, "/pair/request", { id, code, device: right.device });
  assert.equal(requested.status, 200);
  left.link.approve();
  assert.notEqual(left.link.current().epoch, old.epoch);
  const requests = right.requests.length;
  await rejected(send("/fixture"), 423);
  assert.equal(right.requests.length, requests);
});

test("a replacement certificate cannot inherit project approvals, dashboard access, notes or a previous sender", async t => {
  const { left, right, pair, restart } = await fixture(t);
  const oldId = await pair();
  const send = left.link.remoteFor(oldId);
  const project = await mkdtemp(join(scratch, "example-"));
  await writeFile(join(project, "README.md"), "Fixture");
  const session = () => createSession({ parent: left.root, pair: left.link.current(), device: left.device, link: left.link, picker: async () => project });
  const original = session();
  try {
    await original.local("addProject", {});
    await original.local("dashboard", { includeDashboard: true });
    await original.local("note", { text: "Only for the old link" });
    assert.equal(original.status().projects.length, 1);
  } finally { await original.close(); }
  restart();
  const restored = session();
  try {
    assert.equal(restored.status().projects.length, 1);
    assert.equal(restored.status().includeDashboard, true);
    assert.equal(restored.status().notes.length, 1);
  } finally { await restored.close(); }
  await left.link.unlink();
  await right.stop();
  right.key = keys[2];
  right.device.id = randomUUID();
  right.device.name = "New laptop";
  await right.listen();
  restart();
  const next = await pair();
  assert.notEqual(next, oldId);
  const replacement = session();
  try {
    assert.notEqual(replacement.epoch, original.epoch);
    assert.deepEqual(replacement.status().projects, []);
    assert.equal(replacement.status().includeDashboard, false);
    assert.deepEqual(replacement.status().notes, []);
  } finally { await replacement.close(); }
  assert.deepEqual(left.link.current().device, checkDevice(right.device));
  assert.equal(left.link.current().pin, keys[2].fingerprint);
  assert.doesNotMatch(await left.file(), /private-project|session-secret/);
  await rejected(send("/fixture"), 423);
  await rejected(left.link.remoteFor(oldId)("/fixture"), 423);
  denied(() => left.link.authorize(keys[1].fingerprint, next), 403);
});
