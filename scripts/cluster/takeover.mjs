// Local recovery only. A lost heartbeat is not permission to start a second
// writer, run an app, or put files back into an existing project.
import { createHash } from "node:crypto";
import {
  chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, readSync, realpathSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { Worker, parentPort, workerData } from "node:worker_threads";
import { isId, save } from "./core.mjs";
import { expandProject as unpack } from "./sources.mjs";

const digest = /^[a-f0-9]{64}$/;
const timestamp = n => Number.isSafeInteger(n) && n >= 0;
const eligible = row => row.healthy === true && timestamp(row.verifiedAt);
function check(ok) {
  if (!ok) throw Error("Local recovery could not be verified.");
}

function folder(path) {
  check(lstatSync(path).isDirectory() && realpathSync(path) === path);
  return path;
}

// immutable prevents SQLite creating -wal and -shm sidecars even for a
// snapshot originally taken in WAL mode. Only standalone snapshots qualify.
function database(file) {
  const db = new DatabaseSync(pathToFileURL(file).href + "?mode=ro&immutable=1",
    { readOnly: true, allowExtension: false });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
    check(db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check === "ok");
  } finally { db.close(); }
}

// Check each entry before changing permissions. Recheck the content digest
// when loading a receipt or opening a copy, without writing to recovered files.
function inspect(directory, seal) {
  let files = 0, bytes = 0, databases = 0, items = 0;
  const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(256 * 1024);
  function walk(path, depth) {
    check(depth <= 32);
    folder(path);
    for (const name of readdirSync(path).sort()) {
      check(++items <= 10000 && !/-(wal|shm|journal)$/i.test(name));
      const file = join(path, name), info = lstatSync(file);
      hash.update(JSON.stringify([depth, name, info.isDirectory() ? null : info.size]));
      if (info.isDirectory()) { walk(file, depth + 1); continue; }
      check(info.isFile() && info.nlink === 1 && (seal || !(info.mode & 0o222)));
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const opened = fstatSync(fd);
        check(opened.ino === info.ino && opened.dev === info.dev && opened.nlink === 1);
        // Leave even a rejected database read-only. chmod can change ctime.
        if (seal) fchmodSync(fd, 0o400);
        const sealed = fstatSync(fd);
        check(!(sealed.mode & 0o222));
        if (/\.(db|sqlite3?)$/i.test(name)) {
          check(info.size >= 512);
          database(file);
          databases++;
        }
        let size = 0;
        for (;;) {
          const n = readSync(fd, buffer, 0, buffer.length, null);
          if (!n) break;
          size += n;
          hash.update(buffer.subarray(0, n));
        }
        check(size === info.size && fstatSync(fd).ctimeMs === sealed.ctimeMs);
        files++;
        bytes += size;
      } finally { closeSync(fd); }
    }
    if (seal && process.platform !== "win32") chmodSync(path, 0o500);
  }
  walk(directory, 0);
  check(files > 0);
  return { files, bytes, databases, sha256: hash.digest("hex") };
}

// All expensive work stays on a filesystem worker, including SQLite checks,
// unpacking, fsync/chmod and the digest pass over a previously recovered tree.
// No worker receives keys or the backup service, or publishes a receipt.
if (parentPort && workerData?.type === "takeover") {
  const { directory, archive, seal } = workerData;
  try {
    const expected = archive ? unpack(archive, directory) : null;
    const result = inspect(directory, seal);
    if (expected) check(result.files === expected.files && result.bytes === expected.bytes);
    parentPort.postMessage(result);
  } catch { parentPort.postMessage(null); }
}

function verifyTree(directory, seal, archive) {
  return new Promise((resolve, reject) => {
    const thread = new Worker(new URL(import.meta.url), {
      workerData: { type: "takeover", directory, seal, archive }, execArgv: [],
    });
    let report;
    thread.once("message", result => { report = result; });
    thread.once("error", reject);
    thread.once("exit", code => {
      if (code !== 0 || report === undefined) reject(Error("Recovery worker stopped."));
      else resolve(report);
    });
  });
}

export function createTakeover({ root, backup, expandProject = unpack, now = Date.now, graceMs = 8000 }) {
  check(timestamp(graceMs) && lstatSync(root).isDirectory());
  const home = realpathSync(root);
  const restored = join(home, "backup", "restored"), records = join(home, "takeover");
  mkdirSync(records, { mode: 0o700, recursive: true });
  folder(records);
  const ready = new Map(), rejected = new Set(), retry = new Map();
  let offlineSince = null, active, epoch = 0, mode = "idle", failed = false;

  function location(record) {
    check(isId(record.folder) && typeof record.project === "boolean");
    const dir = folder(join(folder(restored), record.folder));
    return record.project ? folder(join(dir, "project")) : dir;
  }
  const receipt = id => join(folder(records), id + ".json");

  // Only the local backup catalog selects which receipts to use. The receipt
  // can name one UUID under restored/, never an arbitrary absolute path.
  function groups() {
    const map = new Map();
    for (const row of backup.status().incoming) {
      if (!/^[a-z0-9_-]{1,64}$/i.test(row.sourceId) || /^dashboard$/i.test(row.sourceId) ||
          !digest.test(row.id) || !timestamp(row.createdAt)) continue;
      if (!map.has(row.sourceId)) map.set(row.sourceId, []);
      map.get(row.sourceId).push(row);
    }
    for (const rows of map.values()) rows.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    // The small workspace must remain usable while a project takes minutes.
    return [...map.values()].sort((a, b) => Number(b[0].sourceId === "workspace") - Number(a[0].sourceId === "workspace"));
  }

  const pending = new Map();
  let startup;
  for (const rows of groups()) for (const row of rows) {
    try {
      const path = receipt(row.id), info = lstatSync(path, { throwIfNoEntry: false });
      if (!info) continue;
      check(info.isFile() && info.nlink === 1 && info.size <= 2048);
      const record = JSON.parse(readFileSync(path, "utf8"));
      check(record.sourceId === row.sourceId && record.id === row.id && !record.rejected);
      check(digest.test(record.sha256) && timestamp(record.recoveredAt));
      // One worker at a time on startup. A tick waiting for one receipt
      // cannot duplicate that restore, or delay a missing workspace behind it.
      const verified = Promise.resolve(startup).then(async () => {
        const result = await verifyTree(location(record), false);
        check(result && result.sha256 === record.sha256);
        ready.set(row.id, { ...record, ...result });
      }).catch(() => { rejected.add(row.id); }).finally(() => pending.delete(row.id));
      pending.set(row.id, verified);
      startup = verified;
    } catch { rejected.add(row.id); }
  }

  async function recover(row) {
    const result = await backup.restore(row.id);
    try {
      const record = { sourceId: row.sourceId, id: row.id, folder: basename(result.directory), project: false };
      check(result.id === row.id && result.files === 1 && result.directory === location(record));
      const names = readdirSync(result.directory);
      check(names.length === 1);
      const name = names[0], file = join(result.directory, name), stat = lstatSync(file);
      check(stat.isFile() && stat.nlink === 1 && stat.size === result.bytes && stat.size === row.bytes);
      check(name.startsWith(row.sourceId + ".") && /^(project\.tar|[a-z0-9]{1,16})$/i.test(name.slice(row.sourceId.length + 1)));
      if (row.sourceId === "workspace") check(/^workspace\.(sqlite|db)$/.test(name));
      let expected = result, archive;
      if (name.endsWith(".project.tar")) {
        // Functions cannot cross the worker boundary. The packaged expander
        // is imported inside the worker; custom async adapters may stage first.
        if (expandProject === unpack) archive = file;
        else expected = await expandProject(file, join(result.directory, "project"));
        record.project = true;
      }
      const destination = record.project ? join(result.directory, "project") : result.directory;
      const verified = await verifyTree(destination, true, archive);
      check(verified && location(record) === destination);
      if (!archive) check(expected.files === verified.files && expected.bytes === verified.bytes);
      if (record.project) {
        chmodSync(file, 0o400);
        if (process.platform !== "win32") chmodSync(result.directory, 0o500);
      }
      Object.assign(record, verified, { recoveredAt: now() });
      save(receipt(row.id), record);
      ready.set(row.id, record);
    } catch {
      // An authentic archive may still contain a broken project or database.
      // Do not repeatedly unpack the same bad payload on every heartbeat.
      rejected.add(row.id);
      save(receipt(row.id), { id: row.id, sourceId: row.sourceId, rejected: true });
    }
  }

  function current(row) {
    const record = ready.get(row.id);
    if (!record || record.sourceId !== row.sourceId) return;
    try { return location(record); }
    catch { ready.delete(row.id); rejected.add(row.id); }
  }

  async function recoverAll(generation) {
    for (const rows of groups()) for (const row of rows) {
      if (pending.has(row.id)) await pending.get(row.id);
      if (generation !== epoch) return;
      if (!eligible(row) || rejected.has(row.id) || now() < (retry.get(row.id) ?? 0)) continue;
      if (current(row)) break;
      try { await recover(row); }
      catch { retry.set(row.id, now() + 60_000); }
      if (current(row)) break;
    }
  }

  function status() {
    const copies = [], alerts = new Set();
    let state = mode;
    const busy = Boolean(active) || pending.size > 0;
    if ((pending.size && mode !== "paused") || (active && mode === "offline")) state = "recovering";
    if (failed) alerts.add("Recovery storage is unavailable.");
    for (const rows of groups()) {
      let directory;
      const row = rows.find(r => eligible(r) && (directory = current(r)));
      if (!row) {
        if (mode === "offline" && !busy) alerts.add("A source has no usable recovery copy.");
        continue;
      }
      const { id, sourceId, label, createdAt, verifiedAt } = row;
      const { files, bytes, databases, recoveredAt } = ready.get(id);
      const fallback = row !== rows[0];
      // Hide the last recovery while a newer healthy version is being checked.
      if (fallback && (busy || mode === "offline") && rows.slice(0, rows.indexOf(row))
        .some(r => eligible(r) && !rejected.has(r.id) && !retry.has(r.id))) continue;
      copies.push({ id, sourceId, label, directory, files, bytes, databases,
        createdAt, verifiedAt, recoveredAt, readOnly: true, fallback });
      // While online a newer backup than the last recovery is normal.
      if (fallback && mode === "offline" && !busy) alerts.add("An earlier verified copy is available. Newer changes may be missing.");
    }
    if (mode === "offline" && !busy) state = copies.length ? "ready" : alerts.size ? "error" : "idle";
    return { state, offlineSince, graceMs, copies, alerts: [...alerts] };
  }

  // Status is polled frequently. Only an explicit open needs a fresh content
  // check of an already published copy. Never trust a path from the caller.
  async function forOpen(id) {
    let copy = status().copies.find(item => item.id === id);
    while (copy) {
      const record = ready.get(copy.id);
      const verified = await verifyTree(copy.directory, false);
      if (ready.get(copy.id) !== record) return;
      if (verified?.sha256 === record.sha256) {
        // The backup may have become unhealthy or been superseded mid-scan.
        return status().copies.find(item => item.id === copy.id && item.directory === copy.directory);
      }
      ready.delete(copy.id);
      rejected.add(copy.id);
      // Reuse normal recovery, including its pause, grace and retry rules.
      // Online, only an already recovered older copy can be offered.
      const view = mode === "offline" ? await tick({ online: false }) : status();
      copy = view.copies.find(item => item.sourceId === copy.sourceId &&
        item.createdAt <= copy.createdAt && item.fallback);
    }
  }

  async function tick({ online, paused = false }) {
    if (paused || online !== false) {
      epoch++;
      offlineSince = null;
      mode = paused ? "paused" : "online";
      if (!paused && pending.size) await startup;
    } else {
      offlineSince ??= now();
      mode = now() - offlineSince < graceMs ? "waiting" : "offline";
      if (mode === "offline") {
        if (!active) {
          failed = false;
          active = recoverAll(epoch).catch(() => { failed = true; }).finally(() => { active = null; });
        }
        await active;
      }
    }
    return status();
  }
  return { tick, status, forOpen };
}
