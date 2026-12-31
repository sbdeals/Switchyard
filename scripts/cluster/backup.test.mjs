import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createBackup } from "./backup.mjs";
import { approvedSources, cleanupSources, expandProject } from "./sources.mjs";

// Route between two isolated roots without opening any sockets.
async function dispatch(peer, path, { method, headers = {}, body }) {
  const req = Object.assign(typeof body === "string" ? Readable.from([Buffer.from(body)]) : body, { method, headers });
  let response, status;
  await peer.handle(req, {
    writeHead(code) { status = code; },
    end(data) { response = new Response(data, { status }); },
  }, path);
  return response;
}

function pair(t, receiver = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "sy-backup-"));
  t.after(() => {
    assert.equal(dirname(realpathSync(root)), realpathSync(tmpdir()));
    assert.match(basename(root), /^sy-backup-/);
    rmSync(root, { recursive: true, force: true });
  });
  const a = join(root, "a"), b = join(root, "b"), file = join(root, "workspace.sqlite");
  writeFileSync(file, randomBytes(1024 * 1024 + 17));
  const state = { time: 1_720_000_000_000, online: true, calls: [], cleaned: 0 };
  const now = () => state.time;
  const sources = async () => {
    const sha256 = createHash("sha256").update(readFileSync(file)).digest("hex");
    const list = [{ id: "workspace", label: "Workspace", path: file, kind: "file", sha256 }];
    list.cleanup = () => state.cleaned++;
    return list;
  };
  const sink = () => createBackup({ root: b, now, sources: async () => [], ...receiver });
  state.peer = sink();
  const remote = (path, options) => {
    if (!state.online) throw Error("Peer offline");
    state.calls.push(path);
    if (state.badReceipt) return Response.json({ checks: [["0".repeat(64), now(), null]] });
    if (state.interrupted && path === "/backup/upload") throw Error("Transfer interrupted");
    return dispatch(state.peer, path, options);
  };
  const sender = () => createBackup({ root: a, sources, remote, now, intervalMs: 1000 });
  return { state, a, b, root, file, sender, sink };
}

test("restarts retry offline versions, skip unchanged uploads, and recover with the source gone", async t => {
  const { state, a, b, file, sender, sink } = pair(t);
  const first = readFileSync(file);
  state.online = false;
  const offline = await sender().tick();
  assert.equal(offline.pending, 1);
  assert.equal(offline.state, "pending");
  state.online = true;
  const restoredSender = sender();
  const [one, again] = await Promise.all([restoredSender.tick(), restoredSender.tick()]);
  assert.equal(one.state, "ready", JSON.stringify(one));
  assert.deepEqual(one, again);
  assert.equal(state.cleaned, 2);
  assert.deepEqual(state.calls, ["/backup/check", "/backup/key", "/backup/upload"]);
  const key = path => readFileSync(path, "utf8");
  assert.notEqual(key(join(a, "backup/keys/out.key")), key(join(b, "backup/keys/out.key")));
  assert.equal(key(join(a, "backup/keys/out.key")), key(join(b, "backup/keys/in.key")));
  assert.equal(JSON.stringify(one).includes(key(join(a, "backup/keys/out.key"))), false);
  assert.equal(JSON.stringify(one).includes("workspace.sqlite"), false);
  assert.equal(JSON.stringify(state.peer.status()).includes(b), false);
  await restoredSender.tick();
  assert.equal(state.calls.length, 3);
  state.time += 1000;
  await restoredSender.tick();
  assert.deepEqual(state.calls.slice(3), ["/backup/check"]);
  writeFileSync(file, "second completed version");
  state.time += 1000;
  assert.equal((await restoredSender.tick()).outgoing.length, 2);
  state.online = false;
  rmSync(file);
  rmSync(a, { recursive: true });
  const peer = sink();
  const [latest, older] = peer.status().incoming;
  assert.equal(older.sourceId, "workspace");
  assert.equal(older.label, "Workspace");
  const recovered = await peer.restore(older.id);
  assert.deepEqual(readFileSync(recovered.paths[0]), first);
  assert.equal(readFileSync((await peer.restore(latest.id)).paths[0], "utf8"), "second completed version");
  assert.notEqual((await peer.restore(older.id)).directory, recovered.directory);
  await assert.rejects(peer.restore("../escape"));
});

test("retry after a connection drops between key confirmation and upload", async t => {
  const { state, sender } = pair(t);
  state.interrupted = true;
  assert.equal((await sender().tick()).pending, 1);
  assert.equal(state.peer.status().incoming.length, 0);
  state.interrupted = false;
  assert.equal((await sender().tick()).state, "ready");
  assert.deepEqual(state.calls, ["/backup/check", "/backup/key", "/backup/upload", "/backup/check", "/backup/upload"]);
});

test("unchanged cycles reuse evidence, bound scrubs and distinguish remote receipts from local restores", async t => {
  const { state, file, sender, sink } = pair(t);
  const spy = t.mock.method(ChildProcess.prototype, "spawn");
  const verifications = () => spy.mock.calls.filter(call => call.arguments[0].args.includes("verify")).length;
  const engine = sender();
  for (let i = 0; i < 4; i++) {
    writeFileSync(file, "version " + i);
    state.time += 1000;
    assert.equal((await engine.tick({ force: true })).outgoing.length, i + 1);
  }
  assert.equal(verifications(), 4); // Only each newly received file.
  const firstReceipt = engine.status().lastVerifiedAt;
  assert.equal(firstReceipt, state.time);
  assert.equal(state.peer.status().lastVerifiedAt, null);
  const before = state.calls.length;
  for (let i = 0; i < 5; i++) {
    state.time += 1000;
    const repeat = await engine.tick({ force: true });
    assert.equal(repeat.lastVerifiedAt, firstReceipt);
    assert.equal(repeat.pending, 0);
  }
  assert.equal(verifications(), 4);
  assert.equal(state.calls.length - before, 5); // One metadata batch per cycle.
  state.time += 6 * 3600000;
  await engine.tick();
  assert.equal(verifications(), 6); // One rotating check on each side.
  await engine.tick({ force: true });
  assert.equal(verifications(), 6);
  await engine.tick({ full: true });
  assert.equal(verifications(), 14);
  const restarted = sender();
  state.peer = sink();
  assert.equal(restarted.status().checking, 4);
  assert.equal((await restarted.tick()).checking, 0);
  assert.equal(verifications(), 22);
  state.time += 5000;
  const version = state.peer.status().incoming[0];
  await state.peer.restore(version.id);
  assert.equal(state.peer.status().lastRestoredAt, state.time);
  assert.equal(state.peer.status().lastVerifiedAt, null);
  const checked = await restarted.tick({ force: true });
  assert.equal(checked.lastRestoredAt, null);
  assert.equal(checked.lastPeerRestoreAt, state.time);
});

test("source failures retry independently, removed approvals stop sending and earlier copies remain recoverable", async t => {
  const { state, root, a, file } = pair(t);
  const other = join(root, "other.txt");
  writeFileSync(other, "healthy snapshot");
  const workspace = { id: "workspace", label: "Workspace", path: file, kind: "file" };
  const project = { id: "demo", label: "Demo", path: other, kind: "file" };
  let missing = true, approved = true, offline = true;
  const sources = async () => {
    const list = approved ? [project, workspace] : [project];
    if (missing) list.sourceErrors = ["Photos is unavailable.", "Notes needs permission."];
    return list;
  };
  const contacted = [];
  const remote = (path, options) => {
    if (path === "/backup/check") {
      const request = JSON.parse(options.body);
      contacted.push(...(request.probe ?? [request.id]));
      if (offline && request.sourceId === "workspace") throw Error("No connection");
    }
    return dispatch(state.peer, path, options);
  };
  const start = () => createBackup({ root: a, remote, sources, now: () => state.time, intervalMs: 300000 });
  const engine = start();
  const initial = await engine.tick();
  assert.equal(initial.pending, 1);
  assert.equal(initial.outgoing.find(row => row.sourceId === "workspace").pending, true);
  assert.deepEqual(initial.alerts, ["Photos is unavailable.", "Notes needs permission."]);
  assert.equal(state.peer.status().incoming[0].sourceId, "demo");
  state.time += 16 * 60000;
  assert.equal(engine.status().stale, 1);
  missing = offline = false;
  const complete = await engine.tick();
  assert.equal(complete.state, "ready");
  assert.equal(complete.stale, 0);
  const older = complete.outgoing.find(row => row.sourceId === "workspace");
  offline = true;
  writeFileSync(file, "changed");
  state.time += 1000;
  assert.equal((await engine.tick({ force: true })).pending, 1);
  contacted.length = 0;
  approved = false;
  offline = false;
  const removed = await engine.tick({ force: true });
  assert.equal(removed.pending, 0);
  assert.equal(removed.state, "ready");
  const restarted = start();
  assert.equal(restarted.status().pending, 0);
  await restarted.tick({ full: true });
  for (const row of removed.outgoing.filter(row => row.sourceId === "workspace")) {
    assert.equal(row.retired, true);
    assert.equal(contacted.includes(row.id), false);
  }
  assert.equal((await state.peer.restore(older.id)).files, 1);
});

test("revoking a project while capture is pending discards its stale inventory but keeps the workspace", async t => {
  const { state, a, file } = pair(t);
  const approved = new Set(["workspace", "project", "dashboard"]);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const sources = async () => {
    const list = [...approved].map(id => ({ id, label: id, path: file, kind: "file" }));
    list.cleanup = () => state.cleaned++;
    started.resolve();
    await finish.promise;
    return list;
  };
  const remote = (path, options) => {
    if (path === "/backup/check") state.calls.push(JSON.parse(options.body).sourceId);
    return dispatch(state.peer, path, options);
  };
  const sender = createBackup({ root: a, sources, remote, isApproved: id => approved.has(id) });
  const running = sender.tick();
  await started.promise;
  for (const id of ["project", "dashboard"]) {
    approved.delete(id);
    sender.revoke(id);
  }
  approved.add("dashboard"); // Re-enabling applies to a fresh capture, never to this one.
  finish.resolve();
  const status = await running;
  assert.equal(state.cleaned, 1);
  assert.equal(status.sourceCount, 1);
  assert.deepEqual(status.outgoing.map(row => row.sourceId), ["workspace"]);
  assert.deepEqual(state.calls, ["workspace"]);
  assert.deepEqual(state.peer.status().incoming.map(row => row.sourceId), ["workspace"]);
  const next = await sender.tick({ force: true });
  assert.equal(next.sourceCount, 2);
  assert.deepEqual(new Set(state.peer.status().incoming.map(row => row.sourceId)), new Set(["workspace", "dashboard"]));
});

for (const stage of ["check", "key", "upload"]) {
  test("revocation aborts an in-flight " + stage + " and suppresses late responses and retries", async t => {
    const { state, a, file } = pair(t);
    const reached = Promise.withResolvers(), release = Promise.withResolvers();
    const id = stage === "key" ? "dashboard" : "project";
    let approved = true;
    // Simulate a transport whose response arrives even after it observes the abort.
    const remote = async (path, options) => {
      state.calls.push(path);
      if (path === "/backup/" + stage) {
        reached.resolve(options);
        await release.promise;
        if (stage === "upload") {
          const meta = JSON.parse(Buffer.from(options.headers["x-backup"], "base64url"));
          return Response.json({ verified: true, id: meta.id });
        }
      }
      return Response.json({ verified: false, needsKey: true });
    };
    const sources = async () => [{ id, label: "Selected", path: file, kind: "file" }];
    const sender = createBackup({ root: a, sources, remote, isApproved: () => approved });
    const running = sender.tick();
    const request = await reached.promise;
    approved = false;
    sender.revoke(id);
    release.resolve();
    assert.equal(request.signal.aborted, true);
    if (stage === "upload") assert.equal(request.body.destroyed, true);
    const status = await running;
    assert.equal(status.pending, 0);
    assert.equal(status.sourceCount, 0);
    assert.equal(status.outgoing[0].retired, true);
    assert.equal(status.outgoing[0].verifiedAt, null);
    assert.deepEqual(status.alerts, []);
    const calls = ["/backup/check", "/backup/key", "/backup/upload"];
    const expected = calls.slice(0, calls.indexOf("/backup/" + stage) + 1);
    assert.deepEqual(state.calls, expected);
    await sender.tick({ full: true });
    assert.deepEqual(state.calls, expected);
  });
}

test("a revoked older version is omitted from a batched probe after another source is sent", async t => {
  const { state, a, file } = pair(t);
  const approved = new Set(["project"]);
  const sources = async () => [...approved].map(id => ({ id, label: id, path: file, kind: "file" }));
  const remote = (path, options) => {
    if (path === "/backup/check") {
      const { sourceId, probe } = JSON.parse(options.body);
      state.calls.push(probe ?? sourceId);
      if (sourceId === "workspace") {
        approved.delete("project");
        sender.revoke("project");
      }
    }
    return dispatch(state.peer, path, options);
  };
  const sender = createBackup({ root: a, sources, remote, isApproved: id => approved.has(id) });
  const old = await sender.tick();
  approved.add("workspace");
  await sender.tick({ force: true });
  assert.deepEqual(state.calls, ["project", "workspace"]);
  assert.equal(sender.status().outgoing.find(row => row.sourceId === "project").retired, true);
  assert.equal((await state.peer.restore(old.outgoing[0].id)).files, 1);
});

test("damaged copies alert on both sides, block restore and never overwrite", async t => {
  const { state, b, sender } = pair(t);
  const engine = sender();
  const sent = await engine.tick();
  const dir = join(b, "backup/incoming", sent.outgoing[0].id);
  const path = join(dir, readdirSync(dir).find(name => name.endsWith(".syp")));
  const damaged = readFileSync(path);
  damaged[damaged.length - 1] ^= 1;
  writeFileSync(path, damaged);
  const report = await engine.tick({ force: true });
  assert.equal(report.state, "error");
  assert.equal(state.peer.status().incoming[0].healthy, false);
  await assert.rejects(state.peer.restore(sent.outgoing[0].id));
  assert.deepEqual(readFileSync(path), damaged);
  assert.deepEqual(readdirSync(join(b, "backup/restored")), []);
});

test("wrong receipts do not advance freshness, missing replicas are queued and catalog damage is reported", async t => {
  const { state, root, sender } = pair(t);
  const engine = sender();
  const initial = await engine.tick();
  state.time += 1000;
  state.badReceipt = true;
  const wrong = await engine.tick({ force: true });
  assert.equal(wrong.lastVerifiedAt, initial.lastVerifiedAt);
  assert.equal(wrong.pending, 1);
  assert.match(wrong.alerts.join(), /receipt/);
  state.badReceipt = false;
  const storage = join(root, "replacement");
  const newSink = () => createBackup({ root: storage, now: () => state.time, sources: async () => [] });
  state.peer = newSink();
  const missing = await engine.tick({ force: true });
  assert.match(missing.alerts.join(), /missing/);
  assert.equal(missing.pending, 1);
  state.time += 1000;
  const repaired = await engine.tick();
  assert.equal(repaired.pending, 0);
  assert.equal(repaired.lastVerifiedAt, state.time);
  const id = initial.outgoing[0].id;
  const file = join(storage, "backup/incoming", id, "record.json");
  const data = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...data, bytes: data.bytes + 1 }));
  const restart = newSink();
  const check = await restart.tick();
  assert.equal(check.state, "error");
  assert.equal(check.incoming[0].healthy, false);
  await assert.rejects(restart.restore(id));
});

test("corrupt uploads, invalid metadata, key replacement and quota exhaustion are rejected", async t => {
  const { state, file, b, sender } = pair(t, { maxVersions: 1 });
  const engine = sender();
  const sent = await engine.tick();
  assert.equal(sent.state, "ready");
  writeFileSync(file, "new version");
  const limited = await engine.tick({ force: true });
  assert.match(limited.alerts.join(), /quota/);
  assert.equal(state.peer.status().incoming.length, 1);
  const body = JSON.stringify({ key: "a".repeat(64) });
  assert.equal((await dispatch(state.peer, "/backup/key", { method: "PUT", body })).status, 409);
  const meta = { id: "0".repeat(64), name: "../escaped.syp", size: 10, createdAt: 1, sourceId: "one", label: "one" };
  assert.equal((await dispatch(state.peer, "/backup/check", { method: "POST", body: JSON.stringify(meta) })).status, 400);
  assert.equal((await dispatch(state.peer, "/backup/restore", { method: "POST", body })).status, 404);
  assert.equal(existsSync(join(b, "escaped.syp")), false);
  const peer = createBackup({ root: b, sources: async () => [] });
  meta.name = "2026-12-30T12-00-00.000Z-a1a1a1a1-1234-1234-1234-000000000000.syp";
  const headers = { "content-length": "10", "x-backup": Buffer.from(JSON.stringify(meta)).toString("base64url") };
  for (const length of [1, 10, 11]) {
    const result = await dispatch(peer, "/backup/upload", { method: "PUT", headers, body: Readable.from([Buffer.alloc(length)]) });
    assert.ok(!result.ok);
  }
  assert.equal(peer.status().incoming.length, 1);
  assert.equal(readdirSync(join(b, "backup")).some(name => name.startsWith(".stage-")), false);
  assert.equal((await peer.restore(sent.outgoing[0].id)).files, 1);
});

test("real SQLite and project exporters deduplicate fresh exports and report offline restore checks", async t => {
  const { state, a, root } = pair(t);
  const project = join(root, "project");
  mkdirSync(project);
  writeFileSync(join(project, "notes.md"), "my restored project");
  const projects = [{ id: "demo", label: "Demo", path: project, kind: "folder" }];
  const sources = async () => {
    const list = await approvedSources({ root: a, projects });
    list.cleanup = () => cleanupSources(list);
    return list;
  };
  const sender = createBackup({ root: a, sources, remote: (path, options) => dispatch(state.peer, path, options) });
  const db = new DatabaseSync(join(a, "workspace.db"));
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE example(value INTEGER); INSERT INTO example VALUES (42)");
    const first = await sender.tick();
    assert.equal(first.state, "ready", JSON.stringify(first));
    assert.equal(first.outgoing.length, 2);
    assert.equal(readdirSync(a).some(name => name.startsWith("sources-")), false);
    const { incoming } = state.peer.status();
    const workspace = await state.peer.restore(incoming.find(row => row.sourceId === "workspace").id);
    const recovered = new DatabaseSync(workspace.paths[0], { readOnly: true });
    try {
      assert.equal(recovered.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      assert.equal(recovered.prepare("SELECT value FROM example").get().value, 42);
    } finally { recovered.close(); }
    const restored = await state.peer.restore(incoming.find(row => row.sourceId === "demo").id);
    const fresh = join(root, "recovered");
    expandProject(restored.paths[0], fresh);
    assert.equal(readFileSync(join(fresh, "notes.md"), "utf8"), "my restored project");
    const repeat = await sender.tick({ force: true });
    assert.equal(repeat.outgoing.length, 2);
    assert.ok(repeat.outgoing.every(row => row.lastRestoredAt === state.time));
    db.exec("INSERT INTO example VALUES (43)");
    const update = await sender.tick({ force: true });
    assert.equal(update.outgoing.length, 3);
    assert.equal(update.outgoing[0].sourceId, "workspace");
  } finally { db.close(); }
});
