import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { createBackup } from "./backup.mjs";
import { approvedSources, cleanupSources, expandProject } from "./sources.mjs";
import { createTakeover } from "./takeover.mjs";

const offline = { online: false };
const sha = data => createHash("sha256").update(data).digest("hex");

function fixture(t) {
  const temp = realpathSync(tmpdir()), home = mkdtempSync(join(temp, "sy-takeover-"));
  t.after(() => {
    assert.equal(dirname(realpathSync(home)), temp);
    assert.match(basename(home), /^sy-takeover-/);
    function unlock(path) {
      assert.equal(realpathSync(path), path);
      const info = lstatSync(path);
      if (info.isDirectory()) {
        chmodSync(path, 0o700);
        for (const name of readdirSync(path)) unlock(join(path, name));
      } else if (info.nlink === 1) chmodSync(path, 0o600);
    }
    unlock(home);
    rmSync(home, { recursive: true, force: true });
  });
  const root = join(home, "peer"), restored = join(root, "backup", "restored");
  mkdirSync(restored, { recursive: true, mode: 0o700 });
  const calls = [], incoming = [], data = new Map();
  let time = 100;
  const now = () => time;
  function add(sourceId, name, content, createdAt, options = {}) {
    const id = sha(randomUUID());
    data.set(id, { name, content });
    incoming.push({ sourceId, label: sourceId, id, createdAt, bytes: Buffer.byteLength(content),
      files: 1, verifiedAt: now(), healthy: true, ...options });
    return id;
  }
  const backup = {
    status: () => ({ incoming }),
    async restore(id) {
      calls.push(id);
      const { content, name } = data.get(id);
      const directory = join(restored, randomUUID());
      mkdirSync(directory, 0o700);
      writeFileSync(join(directory, name), content);
      return { directory, id, bytes: Buffer.byteLength(content), files: 1 };
    },
  };
  const start = (options = {}) => createTakeover({ root, backup, expandProject, now, ...options });
  return { root, home, backup, start, calls, add, advance: ms => { time += ms; }, now };
}

function database(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE notes(value TEXT); INSERT INTO notes VALUES('known row')");
  } finally { db.close(); }
  return readFileSync(file);
}

test("real encrypted exports recover approved folders, files and SQLite with no sender or live services", async t => {
  const { home, root, start, now } = fixture(t);
  const source = join(home, "original"), project = join(home, "app");
  mkdirSync(source, 0o700);
  mkdirSync(project);
  const workspace = join(source, "workspace.db"), db = join(home, "app.db"), note = join(home, "note.txt");
  database(workspace);
  database(db);
  writeFileSync(note, "original note");
  writeFileSync(join(project, "index.js"), "throw Error('never execute')", { mode: 0o700 });
  writeFileSync(join(project, ".env"), "excluded");
  const projects = [
    { kind: "folder", id: "code", label: "App", path: project },
    { kind: "sqlite", id: "rows", label: "Data", path: db },
    { kind: "file", id: "note", label: "Note", path: note },
  ];
  const backup = createBackup({ root, sources: async () => [], now });
  async function remote(path, { method, headers = {}, body }) {
    const request = Object.assign(typeof body === "string" ? Readable.from([Buffer.from(body)]) : body, { method, headers });
    let result, status;
    await backup.handle(request, {
      writeHead(code) { status = code; },
      end(data) { result = new Response(data, { status }); },
    }, path);
    return result;
  }
  const sources = async () => {
    const rows = await approvedSources({ root: source, projects });
    rows.cleanup = () => cleanupSources(rows);
    return rows;
  };
  const sender = createBackup({ root: source, sources, remote, now });
  assert.equal((await sender.tick()).state, "ready");
  writeFileSync(note, "new work on sender");
  const recovered = await start({ backup, graceMs: 0 }).tick(offline);
  assert.equal(recovered.state, "ready", JSON.stringify(recovered));
  assert.equal(recovered.copies.length, 4);
  const copies = Object.fromEntries(recovered.copies.map(row => [row.sourceId, row]));
  for (const id of ["workspace", "rows"]) {
    const file = join(copies[id].directory, id + ".sqlite");
    const db = new DatabaseSync(file, { readOnly: true });
    try { assert.equal(db.prepare("SELECT value FROM notes").get().value, "known row"); }
    finally { db.close(); }
    assert.equal(copies[id].databases, 1);
    assert.equal(lstatSync(file).mode & 0o222, 0);
  }
  assert.deepEqual(readdirSync(copies.code.directory), ["index.js"]);
  assert.equal(lstatSync(join(copies.code.directory, "index.js")).mode & 0o333, 0);
  assert.equal(readFileSync(join(copies.note.directory, "note.txt"), "utf8"), "original note");
  assert.equal(readFileSync(note, "utf8"), "new work on sender");
  assert.deepEqual((await start({ backup }).tick({ online: true })).copies, recovered.copies);
});

test("grace resets on pause and reconnection; concurrent ticks, restarts and repeat outages reuse one copy", async t => {
  const { add, advance, calls, start } = fixture(t);
  const id = add("report", "report.txt", "first", 1);
  const recovery = start();
  assert.equal((await recovery.tick(offline)).state, "waiting");
  advance(7999);
  await recovery.tick({ online: true });
  advance(9000);
  await recovery.tick(offline);
  advance(9000);
  await recovery.tick({ ...offline, paused: true });
  await recovery.tick(offline);
  assert.deepEqual(calls, []);
  advance(8000);
  const [first, other] = await Promise.all([recovery.tick(offline), recovery.tick(offline)]);
  assert.deepEqual(first, other);
  assert.equal(first.copies[0].id, id);
  const next = start({ graceMs: 0 });
  assert.deepEqual((await next.tick({ online: true })).copies, first.copies);
  await next.tick(offline);
  assert.deepEqual(calls, [id]);
  const second = add("report", "report.txt", "second", 2);
  const updated = await next.tick(offline);
  assert.equal(updated.copies[0].id, second);
  assert.equal(readFileSync(join(first.copies[0].directory, "report.txt"), "utf8"), "first");
});

test("corrupt versions fall back independently; unverified, unhealthy and dashboard versions stay untouched", async t => {
  const { home, add, start, calls } = fixture(t);
  const valid = add("workspace", "workspace.db", database(join(home, "test.db")), 1);
  const corrupt = add("workspace", "workspace.db", Buffer.alloc(1024, 77), 3);
  add("workspace", "workspace.db", "not verified", 5, { verifiedAt: null });
  add("workspace", "workspace.db", "unhealthy", 6, { healthy: false });
  add("dashboard", "dashboard.zip", "private", 5);
  const broken = add("app", "app.project.tar", "invalid", 4);
  const other = add("text", "text.txt", "available", 5);
  const recovery = start({ graceMs: 0 });
  const result = await recovery.tick(offline);
  assert.deepEqual(calls, [corrupt, valid, broken, other]);
  assert.deepEqual(result.copies.map(c => c.id), [valid, other]);
  assert.equal(result.copies[0].fallback, true);
  assert.deepEqual(readdirSync(result.copies[0].directory), ["workspace.db"]);
  assert.equal(result.alerts.length, 2);
  await recovery.tick(offline);
  await start({ graceMs: 0 }).tick(offline);
  assert.equal(calls.length, 4);
});

test("untrusted paths and linked files cannot publish a pointer or change the original", async t => {
  const { home, add, start, backup } = fixture(t);
  const outside = join(home, "outside"), original = join(outside, "note.txt");
  mkdirSync(outside);
  writeFileSync(original, "safe");
  const before = lstatSync(original).mode;
  const bad = add("note", "note.txt", "safe", 1);
  add("copy", "copy.txt", "safe", 2);
  backup.restore = async id => {
    const directory = id === bad ? outside : join(home, "peer", "backup", "restored", randomUUID());
    if (id !== bad) { mkdirSync(directory); linkSync(original, join(directory, "copy.txt")); }
    return { id, directory, bytes: 4, files: 1 };
  };
  const result = await start({ graceMs: 0 }).tick(offline);
  assert.equal(result.state, "error");
  assert.deepEqual(result.copies, []);
  assert.equal(lstatSync(original).mode, before);
  assert.equal(readFileSync(original, "utf8"), "safe");
});

test("modified local content is never republished as a verified receipt on restart", async t => {
  const { start, add } = fixture(t);
  add("note", "note.txt", "old", 1);
  const old = (await start({ graceMs: 0 }).tick(offline)).copies[0];
  const file = join(old.directory, "note.txt");
  chmodSync(file, 0o600);
  writeFileSync(file, "new");
  chmodSync(file, 0o400);
  const restarted = start();
  assert.deepEqual(restarted.status().copies, []);
  assert.deepEqual((await restarted.tick({ online: true })).copies, []);
  assert.equal(readFileSync(file, "utf8"), "new");
});

test("opening a changed copy rechecks bytes and recovers an earlier version of that source", async t => {
  const { start, add, calls } = fixture(t);
  const older = add("note", "note.txt", "first", 1);
  const newest = add("note", "note.txt", "later", 2);
  const other = add("other", "other.txt", "unrelated", 3);
  const worker = start({ graceMs: 0 });
  const original = (await worker.tick(offline)).copies.find(copy => copy.id === newest);
  assert.equal(await worker.forOpen(older), undefined);
  assert.deepEqual(await worker.forOpen(newest), original);
  const file = join(original.directory, "note.txt");
  chmodSync(file, 0o600);
  writeFileSync(file, "wrong");
  chmodSync(file, 0o400);
  const fallback = await worker.forOpen(newest);
  assert.equal(fallback.id, older);
  assert.equal(fallback.fallback, true);
  assert.equal(readFileSync(join(fallback.directory, "note.txt"), "utf8"), "first");
  assert.equal(readFileSync(file, "utf8"), "wrong");
  assert.match(worker.status().alerts.join(" "), /earlier verified copy/);
  assert.equal(await worker.forOpen(newest), undefined);
  assert.deepEqual(calls, [newest, other, older]);
});

test("opening a copy checks cached fallback files too and refuses unrelated copies", async t => {
  const { start, add, calls } = fixture(t);
  const older = add("note", "note.txt", "first", 1);
  const other = add("other", "other.txt", "unrelated", 3);
  const worker = start({ graceMs: 0 });
  const first = (await worker.tick(offline)).copies.find(copy => copy.id === older);
  const newest = add("note", "note.txt", "later", 2);
  const second = (await worker.tick(offline)).copies.find(copy => copy.id === newest);
  for (const copy of [first, second]) {
    const file = join(copy.directory, "note.txt");
    chmodSync(copy.directory, 0o700);
    chmodSync(file, 0o600);
    rmSync(file);
  }
  assert.equal(await worker.forOpen(newest), undefined);
  assert.deepEqual(worker.status().copies.map(copy => copy.id), [other]);
  assert.deepEqual(calls, [older, other, newest]);
});

test("a copy that becomes unhealthy during an open check is no longer eligible", async t => {
  const { start, add, backup } = fixture(t);
  const id = add("note", "note.txt", "original", 1);
  const worker = start({ graceMs: 0 });
  await worker.tick(offline);
  const opening = worker.forOpen(id);
  backup.status().incoming[0].healthy = false;
  assert.equal(await opening, undefined);
  assert.deepEqual(worker.status().copies, []);
});

test("a pause while restoring stops the next source; resuming reuses completed work", async t => {
  const { add, start, calls, backup } = fixture(t);
  const first = add("one", "one.txt", "first", 1);
  const second = add("two", "two.txt", "second", 2);
  const { promise, resolve } = Promise.withResolvers(), restore = backup.restore;
  backup.restore = async id => { await promise; return restore(id); };
  const worker = start({ graceMs: 0 });
  const recovering = worker.tick(offline);
  assert.equal(worker.status().state, "recovering");
  await worker.tick({ ...offline, paused: true });
  resolve();
  assert.equal((await recovering).state, "paused");
  assert.deepEqual(calls, [first]);
  assert.equal((await worker.tick(offline)).copies.length, 2);
  assert.deepEqual(calls, [first, second]);
});

test("archive restore errors use an earlier version without hammering disk or leaking paths", async t => {
  const { advance, add, start, backup } = fixture(t);
  const first = add("doc", "doc.txt", "older", 1);
  const latest = add("doc", "doc.txt", "newer", 2);
  const restore = backup.restore;
  let attempts = 0;
  backup.restore = async id => {
    if (id === latest && ++attempts === 1) throw Error("Private failure details");
    return restore(id);
  };
  const recovery = start({ graceMs: 0 });
  const fallback = await recovery.tick(offline);
  assert.equal(fallback.copies[0].id, first);
  assert.doesNotMatch(JSON.stringify(fallback), /Private failure details/);
  await recovery.tick(offline);
  assert.equal(attempts, 1);
  advance(60_000);
  assert.equal((await recovery.tick(offline)).copies[0].id, latest);
  assert.equal(attempts, 2);
});

test("a newer backup is normal online and hides a stale pointer during recovery", async t => {
  const { add, backup, start } = fixture(t);
  const original = add("notes", "notes.txt", "first", 1);
  const worker = start({ graceMs: 0 });
  await worker.tick(offline);
  const updated = add("notes", "notes.txt", "second", 2);
  const online = await worker.tick({ online: true });
  assert.deepEqual(online.alerts, []);
  assert.equal(online.copies[0].id, original);
  assert.equal(online.copies[0].fallback, true);
  const { promise, resolve } = Promise.withResolvers(), restore = backup.restore;
  backup.restore = async id => { await promise; return restore(id); };
  const completion = worker.tick(offline);
  assert.equal(worker.status().state, "recovering");
  assert.deepEqual(worker.status().copies, []);
  resolve();
  const latest = await completion;
  assert.equal(latest.copies[0].id, updated);
  assert.equal(latest.copies[0].fallback, false);
});

test("project expansion and restart checks leave the heartbeat and status page responsive", async t => {
  const { home, start, calls, add } = fixture(t);
  const source = join(home, "source"), project = join(home, "project");
  mkdirSync(source, 0o700);
  mkdirSync(project);
  const db = database(join(source, "workspace.db"));
  for (let i = 0; i < 2338; i++) writeFileSync(join(project, "entry-" + i), "file " + i);
  const list = await approvedSources({ root: source, projects: [{ id: "code", label: "Code", path: project, kind: "folder" }] });
  let archive;
  try { archive = add("code", "code.project.tar", readFileSync(list.find(r => r.id === "code").path), 5); }
  finally { cleanupSources(list); }
  const workspace = add("workspace", "workspace.sqlite", db, 4);
  async function measure(stage) {
    let last = performance.now(), maxGap = 0, beats = 0, workspaceOnly = false, partial = false;
    const begun = last;
    function gap() {
      const time = performance.now();
      maxGap = Math.max(maxGap, time - last);
      last = time;
    }
    const timer = setInterval(() => {
      gap();
      beats++;
      const state = worker.status();
      if (state.copies.length === 1 && state.copies[0].id === workspace) workspaceOnly = true;
      if (state.copies.some(c => c.id === archive && c.files !== 2338)) partial = true;
    }, 10);
    const worker = start({ graceMs: 0 });
    const immediate = worker.status();
    let result;
    try { result = await worker.tick(offline); }
    finally { clearInterval(timer); }
    gap();
    const duration = last - begun;
    t.diagnostic(stage + ": " + Math.round(duration) + " ms, " + beats + " heartbeats, longest gap " + Math.round(maxGap) + " ms");
    assert.equal(result.copies.find(c => c.id === archive)?.files, 2338);
    return { beats, duration, maxGap, partial, workspaceOnly, immediate };
  }
  const first = await measure("recovery"), second = await measure("restart");
  for (const timing of [first, second]) {
    assert.ok(timing.beats > 0 && timing.maxGap < timing.duration * 0.8, "heartbeat stalled");
    assert.equal(timing.partial, false);
    assert.equal(timing.workspaceOnly, true);
  }
  assert.equal(second.immediate.state, "recovering");
  assert.deepEqual(second.immediate.copies, []);
  assert.deepEqual(calls, [workspace, archive]);
});
