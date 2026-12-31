import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, linkSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { Readable } from "node:stream";
import test from "node:test";
import { createWorkspace } from "./workspace.mjs";

// Simulate the authenticated connection in memory. Do not open any sockets.
async function dispatch(target, path, { method, body, headers }) {
  const req = Object.assign(Readable.from([Buffer.from(body)]), { method, headers });
  let init, response;
  await target.handle(req, {
    writeHead(status, headers) { init = { status, headers }; },
    end(data) { response = new Response(data, init); },
  }, path);
  return response;
}

function pair(t) {
  const parent = realpathSync(tmpdir());
  const dir = mkdtempSync(join(parent, "sy-workspace-"));
  const a = randomUUID(), b = randomUUID();
  const state = { dir, online: true, calls: [] };
  const remote = target => async (path, options) => {
    if (!state.online) throw new Error("Disconnected");
    state.calls.push({ path, options });
    const result = await dispatch(state[target], path, options);
    return state.intercept ? state.intercept(result) : result;
  };
  state.left = { root: join(dir, "one"), selfId: a, peerId: b, remote: remote("two") };
  state.right = { root: join(dir, "two"), selfId: b, peerId: a, remote: remote("one") };
  t.after(() => {
    state.one?.close();
    state.two?.close();
    assert.equal(dirname(realpathSync(dir)), parent);
    assert.match(basename(dir), /^sy-workspace-/);
    rmSync(dir, { recursive: true });
  });
  state.one = createWorkspace(state.left);
  state.two = createWorkspace(state.right);
  return state;
}

test("both machines accept writes offline, survive a restart and converge in either direction", async t => {
  const p = pair(t);
  p.online = false;
  const first = p.one.add("same text");
  const second = p.two.add("same text");
  assert.notEqual(first.id, second.id);
  assert.equal(first.origin, p.left.selfId);
  await assert.rejects(p.one.tick(), /Disconnected/);
  await assert.rejects(p.two.tick(), /Disconnected/);
  p.one.close();
  p.two.close();
  p.one = createWorkspace(p.left);
  p.two = createWorkspace(p.right);
  assert.deepEqual(p.one.notes(), [first]);
  assert.deepEqual(p.two.notes(), [second]);
  p.online = true;
  assert.deepEqual(await p.one.tick(), { synced: true, pending: 0 });
  assert.deepEqual(p.one.notes(), p.two.notes());
  assert.equal(p.two.notes().length, 2);
  p.one.add("new note from one");
  p.two.add("🔧 new note from two");
  await Promise.all([p.one.tick(), p.one.tick(), p.two.tick()]);
  assert.equal(p.calls.length, 3);
  assert.deepEqual(p.one.notes(), p.two.notes());
  assert.equal(p.two.notes().length, 4);
});

test("a missing acknowledgement, duplicate request and restart never duplicate a committed note", async t => {
  const p = pair(t);
  const first = p.one.add("delivered");
  p.intercept = () => { throw new Error("Reply lost"); };
  await assert.rejects(p.one.tick(), /Reply lost/);
  assert.deepEqual(p.two.notes(), [first]);
  p.one.close();
  p.one = createWorkspace(p.left);
  p.intercept = null;
  await p.one.tick();
  assert.deepEqual(p.two.notes(), [first]);
  const { path, options } = p.calls[0];
  assert.equal((await dispatch(p.two, path, options)).status, 200);
  assert.deepEqual(p.two.notes(), [first]);
});

test("bounded batches make forward progress while accepting interleaved local writes", async t => {
  const p = pair(t);
  for (let i = 0; i < 70; i++) {
    p.one.add("\\".repeat(2048));
    p.two.add("note " + i);
  }
  assert.deepEqual(await p.one.tick(), { synced: false, pending: 76 });
  assert.equal(p.one.notes().length, 102);
  p.intercept = result => {
    p.one.add("appended while awaiting a reply");
    p.intercept = null;
    return result;
  };
  assert.deepEqual(await p.one.tick(), { synced: false, pending: 13 });
  assert.deepEqual(await p.one.tick(), { synced: true, pending: 0 });
  assert.equal(p.one.notes().length, 141);
  assert.deepEqual(p.one.notes(), p.two.notes());
  assert.deepEqual(p.calls.map(({ options }) => JSON.parse(options.body).entries.length), [32, 32, 7]);
});

test("rejects spoofed origins, altered records, gaps, unknown fields, invalid receipts and browser requests", async t => {
  const p = pair(t);
  p.one.add("first");
  p.one.add("second");
  p.left.remote = async (path, options) => {
    p.calls.push({ path, options });
    throw new Error("Disconnected");
  };
  p.one.close();
  p.one = createWorkspace(p.left);
  await assert.rejects(p.one.tick());
  const { path, options } = p.calls[0];
  for (const change of [
    packet => packet.from = randomUUID(),
    packet => packet.to = randomUUID(),
    packet => packet.entries[1].origin = p.right.selfId,
    packet => packet.entries[1].text = "edited",
    packet => packet.entries[1].createdAt++,
    packet => packet.entries[1].id = "0".repeat(64),
    packet => packet.entries[1].path = "../private",
    packet => packet.entries.shift(),
    packet => packet.receipt = packet.head,
    packet => packet.head.id = "0".repeat(64),
  ]) {
    const packet = JSON.parse(options.body);
    change(packet);
    const response = await dispatch(p.two, path, { ...options, body: JSON.stringify(packet) });
    assert.ok([400, 409].includes(response.status));
    assert.deepEqual(p.two.notes(), [], "the whole batch must roll back");
  }
  assert.equal((await dispatch(p.two, "/workspace/file", options)).status, 404);
  assert.equal((await dispatch(p.two, path, { ...options, body: "x".repeat(170_000) })).status, 413);
  assert.equal((await dispatch(p.two, path, { ...options, headers: { ...options.headers, origin: "https://example.com" } })).status, 403);
  assert.deepEqual(p.two.notes(), []);
});

test("a false receipt or damaged reply does not advance a cursor or insert partial data", async t => {
  const p = pair(t);
  p.one.add("left");
  p.two.add("right");
  p.intercept = async result => {
    const data = await result.json();
    data.receipt = { seq: 0, id: "" };
    return Response.json(data);
  };
  await assert.rejects(p.one.tick(), { status: 409 });
  assert.equal(p.one.notes().length, 1);
  p.intercept = () => Response.json({ text: "a".repeat(200000) });
  await assert.rejects(p.one.tick(), { status: 413 });
  p.intercept = null;
  await p.one.tick();
  assert.deepEqual(p.one.notes(), p.two.notes());
  assert.equal(p.one.notes().length, 2);
});

test("a stale restored writer cannot overwrite a divergent history or change the paired identity", async t => {
  const p = pair(t);
  const file = join(p.left.root, "workspace.db"), old = join(p.dir, "old.db");
  p.one.add("shared prefix");
  const source = new DatabaseSync(file, { readOnly: true });
  try { await backup(source, old); } finally { source.close(); }
  const newer = p.one.add("newer history");
  await p.one.tick();
  p.one.close();
  const restored = new DatabaseSync(file, { readOnly: true });
  try { assert.equal(restored.prepare("SELECT text FROM notes WHERE id=?").get(newer.id).text, newer.text); }
  finally { restored.close(); }
  copyFileSync(old, file);
  assert.throws(() => createWorkspace({ ...p.left, peerId: randomUUID() }), { status: 409 });
  p.one = createWorkspace(p.left);
  const branch = p.one.add("stale branch");
  await assert.rejects(p.one.tick(), { status: 409 });
  await assert.rejects(p.two.tick(), { status: 409 });
  assert.ok(p.one.notes().some(note => note.id === branch.id));
  assert.ok(p.two.notes().some(note => note.id === newer.id));
});

test("validates the database on open and refuses linked paths", t => {
  const p = pair(t);
  p.one.add("original");
  p.one.close();
  const file = join(p.left.root, "workspace.db");
  const source = new DatabaseSync(file);
  try { source.exec("UPDATE notes SET text='damaged'"); } finally { source.close(); }
  assert.throws(() => createWorkspace(p.left), { status: 409 });
  const other = join(p.dir, "other");
  writeFileSync(other, "unrelated");
  linkSync(other, join(p.dir, "workspace.db"));
  assert.throws(() => createWorkspace({ ...p.left, root: p.dir }), { status: 400 });
});

test("rejects empty or oversized notes before writing", t => {
  const { one } = pair(t);
  for (const value of [null, 123, {}, [], "  ", "\0", "a\ud800", "é".repeat(1025)]) {
    assert.throws(() => one.add(value), { status: 400 });
  }
  assert.deepEqual(one.notes(), []);
  const text = "é".repeat(1024);
  assert.equal(one.add(text).text, text);
});

test("an older in-flight reply cannot roll back a newer inbound exchange", async t => {
  const p = pair(t);
  p.two.add("earlier");
  p.intercept = async response => {
    p.intercept = null;
    p.two.add("later");
    await p.two.tick();
    return response;
  };
  assert.deepEqual(await p.one.tick(), { synced: true, pending: 0 });
  assert.deepEqual(p.one.notes(), p.two.notes());
  assert.equal(p.one.notes().length, 2);
});

test("shutdown blocks a late response from writing, even if the transport ignores cancellation", async t => {
  const p = pair(t);
  p.two.add("later");
  p.intercept = response => {
    p.one.close();
    return response;
  };
  await assert.rejects(p.one.tick(), { name: "AbortError" });
  assert.equal(p.calls[0].options.signal.aborted, true);
  p.one = createWorkspace(p.left);
  assert.deepEqual(p.one.notes(), []);
  p.intercept = null;
  await p.one.tick();
  assert.deepEqual(p.one.notes(), p.two.notes());
});

test("a full device cannot evict earlier notes or take its peer's reserved capacity", async t => {
  const p = pair(t);
  const oldest = p.one.add("first");
  for (let i = 1; i < 1024; i++) p.one.add("note " + i);
  assert.throws(() => p.one.add("one too many"), { status: 507 });
  const incoming = p.two.add("peer still has space");
  await p.one.tick();
  const notes = p.one.notes();
  assert.equal(notes.length, 1025);
  assert.ok(notes.some(note => note.id === oldest.id));
  assert.ok(notes.some(note => note.id === incoming.id));
});
