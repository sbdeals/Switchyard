// The host authenticates the peer and encrypts the transport BEFORE dispatching
// any /backup/ request. Recovery and source approvals remain local-only.
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  constants, createReadStream, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const cli = fileURLToPath(new URL("../peer-backup.mjs", import.meta.url));
const run = promisify(execFile);
const version = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}\.syp$/;
const digest = /^[0-9a-f]{64}$/;
const hour = 3600_000;
const validTime = time => Number.isSafeInteger(time) && time >= 0;
const batchSize = 16; // Both request and response stay below the 2 KiB limit.
const stat = file => lstatSync(file, { throwIfNoEntry: false });
const inside = (parent, path) => (path + sep).toLowerCase().startsWith((parent + sep).toLowerCase());
function check(condition, status = 400) {
  if (!condition) throw Object.assign(new Error("Backup request rejected."), { status });
}
function directory(path) {
  if (!stat(path)) mkdirSync(path, { mode: 0o700 });
  const info = lstatSync(path);
  check(info.isDirectory() && (!process.getuid || (info.uid === process.getuid() && !(info.mode & 0o077))));
  return path;
}
function write(path, data) {
  writeFileSync(path, data, { flag: "wx", mode: 0o600, flush: true });
}
function read(path, max) {
  const info = lstatSync(path);
  check(info.isFile() && info.nlink === 1 && info.size <= max && (!process.getuid || !(info.mode & 0o077)));
  return readFileSync(path, "utf8");
}
function identity({ sourceId, label }) {
  check(typeof sourceId === "string" && /^[a-z0-9_-]{1,64}$/i.test(sourceId));
  check(typeof label === "string" && label.trim() && label.length <= 80 && !/[\\/\p{Cc}\p{Cf}]/u.test(label));
  return { sourceId, label };
}
function metadata(value) {
  const { id, name, size, createdAt } = value;
  check(typeof id === "string" && digest.test(id) && typeof name === "string" && version.test(name));
  check(Number.isSafeInteger(size) && size > 0 && Number.isSafeInteger(createdAt) && createdAt >= 0);
  return { id, name, size, createdAt, ...identity(value) };
}
async function archive(command, key, ...args) {
  const result = await run(process.execPath, [cli, command, "--key-file", key, ...args],
    { windowsHide: true, maxBuffer: 16384 });
  return JSON.parse(result.stdout);
}
async function json(req) {
  const parts = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    check(bytes <= 2048, 413);
    parts.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(parts).toString("utf8"));
}

// Hash approved files without following links. Directory snapshots are also
// checked by peer-backup against the dashboard completion and test records.
async function fingerprint(source, home, limit) {
  const path = resolve(source.path);
  const full = realpathSync.native(path);
  const canonical = process.platform === "darwin" ? path.replace(/^\/(tmp|var)\//, "/private/$1/") : path;
  check(canonical.toLowerCase() === full.toLowerCase() && !inside(home, full) && !inside(full, home));
  const file = source.kind === "file";
  check(file ? lstatSync(path).isFile() : source.kind === "snapshot" && lstatSync(path).isDirectory());
  const hash = createHash("sha256");
  let bytes = 0, count = 0;
  async function visit(item, depth) {
    check(depth <= 3 && ++count <= 20000);
    const info = lstatSync(item);
    if (!file) hash.update(JSON.stringify([depth, basename(item), info.isDirectory() ? null : info.size]));
    if (info.isDirectory()) {
      for (const child of readdirSync(item).sort()) await visit(join(item, child), depth + 1);
    } else {
      check(info.isFile() && info.nlink === 1);
      bytes += info.size;
      check(bytes <= limit, 507);
      for await (const chunk of createReadStream(item)) hash.update(chunk);
    }
  }
  await visit(path, 1);
  const value = hash.digest("hex");
  if (source.sha256 != null) check(file && source.sha256.toLowerCase() === value);
  return { value, bytes, path };
}

export function createBackup({ root, sources, remote, isApproved = () => true, now = Date.now, intervalMs = 3600000,
  quotaBytes = 10 * 1024 ** 3, maxVersions = 256 }) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  check(lstatSync(root).isDirectory());
  const home = directory(join(realpathSync(root), "backup"));
  // The host installs a private inheritable ACL on root on Windows.
  const keys = directory(join(home, "keys"));
  const restored = directory(join(home, "restored"));
  const outgoing = [], incoming = [], startup = new Set();
  const outbound = join(keys, "out.key"), inbound = join(keys, "in.key");
  const bucket = rows => join(home, rows === outgoing ? "outgoing" : "incoming");
  const pathOf = (rows, row) => join(bucket(rows), row.id, row.name);
  const all = () => [...outgoing, ...incoming];
  const used = () => all().reduce((sum, r) => sum + r.size, 0);
  const space = size => check(all().length < maxVersions && used() + size <= quotaBytes, 507);
  let active, transfer, uploading = false, lastAttemptAt = null, nextRunAt = null;
  const inventory = new Set(), revoked = new Set();
  const allowed = id => !revoked.has(id) && isApproved(id) === true;
  const permitted = row => !row.retired && allowed(row.sourceId);
  let errors = new Set(), receiveError = null;
  // Never reuse a persisted filesystem fingerprint as evidence. A restart
  // requires authenticating the catalog again on the first tick or access.
  const cache = new WeakMap(), verifying = new WeakMap(), recheck = new WeakSet();
  let scrubAfter = 0;

  for (const rows of [outgoing, incoming]) {
    for (const id of readdirSync(directory(bucket(rows)))) {
      try {
        check(digest.test(id));
        const dir = join(bucket(rows), id);
        check(lstatSync(dir).isDirectory());
        const row = JSON.parse(read(join(dir, "record.json"), 2048));
        check(metadata(row).id === id);
        check(typeof row.healthy === "boolean" && Number.isSafeInteger(row.bytes) && row.bytes > 0 &&
          Number.isSafeInteger(row.files) && row.files > 0);
        check(row.verifiedAt == null || validTime(row.verifiedAt));
        check(row.lastRestoredAt == null || validTime(row.lastRestoredAt));
        if (rows === outgoing) {
          check(typeof row.pending === "boolean" && typeof row.fingerprint === "string" && digest.test(row.fingerprint));
          check(row.pending || validTime(row.verifiedAt));
        } else check(validTime(row.verifiedAt));
        rows.push(row);
      } catch { startup.add("Backup catalog needs attention."); }
    }
    rows.sort((a, b) => a.createdAt - b.createdAt);
  }
  if (!stat(outbound) && !outgoing.length) write(outbound, randomBytes(32).toString("hex"));

  function save(rows, row, stage) {
    const dir = stage ?? join(bucket(rows), row.id);
    const file = join(dir, "record.json");
    const temp = join(dir, randomUUID() + ".tmp");
    write(temp, JSON.stringify(row));
    renameSync(temp, file);
    if (stage) {
      const target = join(bucket(rows), row.id);
      check(!stat(target), 409);
      renameSync(stage, target);
      rows.push(row);
      cache.set(row, { signature: signature(rows, row), at: now() });
    }
  }
  async function staging(fn) {
    const dir = join(home, ".stage-" + randomUUID());
    mkdirSync(dir, 0o700);
    try { return await fn(dir); }
    finally {
      if (stat(dir) && dirname(realpathSync(dir)) === home) rmSync(dir, { recursive: true });
    }
  }
  function status() {
    const alerts = new Set([...startup, ...errors]);
    if (receiveError) alerts.add(receiveError);
    if (all().some(row => !row.healthy)) alerts.add("A stored backup failed verification. Check other versions before recovering.");
    const enabled = outgoing.filter(row => !row.retired);
    const waiting = row => !!row.pending || recheck.has(row);
    const pending = enabled.filter(waiting).length;
    const stale = [...new Map(enabled.map(row => [row.sourceId, row])).values()].filter(row =>
      row.pending ? now() - (row.pendingSince ?? row.createdAt) >= Math.max(900000, intervalMs * 3)
        : now() - row.verifiedAt >= Math.max(48 * hour, intervalMs * 3));
    for (const row of stale) alerts.add(row.label + " has no recent verified peer receipt.");
    const view = rows => rows.map(row => {
      const { id, sourceId, label, createdAt, verifiedAt, lastRestoredAt = null, bytes, files, healthy, retired = false } = row;
      return { id, sourceId, label, createdAt, verifiedAt, lastRestoredAt, bytes, files, healthy,
        pending: waiting(row) && !retired, retired };
    }).sort((a, b) => b.createdAt - a.createdAt);
    const latest = times => times.length ? Math.max(...times) : null;
    const lastVerifiedAt = latest(outgoing.map(row => row.verifiedAt).filter(validTime));
    const lastRestoredAt = latest(incoming.map(row => row.lastRestoredAt).filter(validTime));
    const lastPeerRestoreAt = latest(outgoing.map(row => row.lastRestoredAt).filter(validTime));
    const checking = all().filter(row => !cache.has(row) && row.healthy).length;
    return {
      state: active ? "running" : alerts.size ? "error" : pending ? "pending" :
        checking || !enabled.length ? "idle" : "ready",
      lastAttemptAt, lastVerifiedAt, lastRestoredAt, lastPeerRestoreAt, nextRunAt, intervalMs, checking, stale: stale.length,
      alerts: [...alerts], pending, sourceCount: inventory.size, incoming: view(incoming), outgoing: view(outgoing),
      usedBytes: used(), quotaBytes, maxVersions,
    };
  }

  function signature(rows, row) {
    const file = pathOf(rows, row);
    return [file, rows === incoming ? inbound : outbound].map(path => {
      const s = lstatSync(path, { bigint: true });
      check(s.isFile() && s.nlink === 1n && (path !== file || s.size === BigInt(row.size)), 409);
      return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.mode].join(":");
    }).join("/");
  }
  async function verify(rows, row, full = false) {
    if (verifying.has(row)) return verifying.get(row);
    const task = authenticate(rows, row, full).finally(() => verifying.delete(row));
    verifying.set(row, task);
    return task;
  }
  async function authenticate(rows, row, full) {
    try {
      const previous = signature(rows, row);
      if (!full && row.healthy && cache.get(row)?.signature === previous) return;
      const checked = await archive("verify", rows === incoming ? inbound : outbound, "--archive", pathOf(rows, row));
      check(checked.sha256 === row.id && checked.bytes === row.bytes && checked.files === row.files &&
        signature(rows, row) === previous);
      cache.set(row, { signature: previous, at: now() });
      row.healthy = true;
      if (rows === incoming) row.verifiedAt = now();
    } catch {
      cache.delete(row);
      row.healthy = false;
      save(rows, row);
      throw Object.assign(new Error("Backup verification failed."), { status: 409 });
    }
    save(rows, row);
  }

  function retire(row, retired) {
    if (retired === !!row.retired) return;
    row.retired = retired;
    recheck.delete(row);
    save(outgoing, row);
  }
  // Invalidate the snapshot already being captured, even if the owner immediately
  // opts back in. Only a new inventory may authorize that source again.
  function revoke(id) {
    revoked.add(id);
    inventory.delete(id);
    const current = transfer;
    if (current?.rows.some(row => row.sourceId === id)) {
      current.controller.abort();
      current.body?.destroy?.();
    }
    for (const row of outgoing) if (row.sourceId === id) retire(row, true);
  }

  async function capture(source) {
    const info = identity({ sourceId: source.id, label: source.label });
    const { value, bytes, path } = await fingerprint(source, home, quotaBytes);
    if (!allowed(source.id)) return;
    const latest = outgoing.findLast(row => row.sourceId === source.id);
    if (latest?.healthy && latest.fingerprint === value) return;
    space(bytes);
    await staging(async dir => {
      const args = source.kind === "file" ? ["--sha256", value] : [];
      const result = await archive("create", outbound, "--approved-snapshot", path, "--out", dir, ...args);
      if (!allowed(source.id)) return;
      const size = lstatSync(result.archive).size;
      space(size);
      save(outgoing, { ...info, id: result.sha256, name: basename(result.archive), createdAt: now(), size,
        bytes: result.bytes, files: result.files, healthy: true, fingerprint: value, pending: true, verifiedAt: null }, dir);
    });
  }

  // The cycle serializes outbound calls. Check the live approval immediately
  // before each request, including the key exchange and batched receipt probes.
  async function call(rows, path, options) {
    check(rows.every(permitted));
    const controller = new AbortController(), { signal } = controller;
    transfer = { rows, controller, body: options.body };
    try {
      const response = await remote("/backup/" + path, { ...options, redirect: "error", signal });
      if (!response.ok || signal.aborted || !rows.every(permitted)) {
        await response.body?.cancel();
        check(false, response.status);
      }
      const result = await json(response.body);
      signal.throwIfAborted();
      return result;
    } finally { transfer = null; }
  }
  function receiptFor(row, remoteTime, restoredAt, fresh) {
    recheck.delete(row);
    const changed = fresh || row.pending || row.peerVerifiedAt !== remoteTime;
    if (!changed && (row.lastRestoredAt ?? null) === restoredAt) return;
    if (validTime(restoredAt)) row.lastRestoredAt = restoredAt;
    if (changed) {
      row.verifiedAt = now();
      row.peerVerifiedAt = remoteTime;
    }
    row.pending = false;
    delete row.pendingSince;
    save(outgoing, row);
  }
  function failed(row, code) {
    if (!row.pending || row.pendingSince == null) {
      row.pendingSince = now();
      row.pending = true;
      save(outgoing, row);
    }
    if (code === 507) errors.add("Peer storage quota reached.");
    else if (code === 409) errors.add(row.label + " failed peer backup verification.");
  }
  async function send(row) {
    const body = JSON.stringify(metadata(row));
    const file = pathOf(outgoing, row), before = lstatSync(file);
    check(before.isFile() && before.nlink === 1 && before.size === row.size, 409);
    let receipt = await call([row], "check", { method: "POST", body });
    if (!receipt.verified) {
      if (receipt.needsKey) {
        const key = read(outbound, 64);
        check(digest.test(key));
        await call([row], "key", { method: "PUT", body: JSON.stringify({ key }) });
      }
      // The peer may be slow to reply. Reject a local path or file swap during
      // the handshake and stream from the checked descriptor.
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const after = await handle.stat();
        check(after.isFile() && after.dev === before.dev && after.ino === before.ino &&
          after.size === before.size && after.ctimeMs === before.ctimeMs, 409);
        if (!permitted(row)) return;
        const stream = handle.createReadStream({ autoClose: false, end: row.size - 1 });
        receipt = await call([row], "upload", { method: "PUT", body: stream, duplex: "half",
          headers: { "content-length": String(row.size), "x-backup": Buffer.from(body).toString("base64url") } });
      } finally { await handle.close(); }
    }
    if (!permitted(row)) return;
    check(receipt.verified === true && receipt.id === row.id, 409);
    receiptFor(row, validTime(receipt.checkedAt) ? receipt.checkedAt : null, receipt.lastRestoredAt ?? null, true);
  }
  // A peer's cached proof can confirm presence or report a later restore.
  // It must not move the receipt time forward without a new verification.
  async function probe(rows) {
    const body = JSON.stringify({ probe: rows.map(row => row.id) });
    const { checks } = await call(rows, "check", { method: "POST", body });
    check(Array.isArray(checks) && checks.length === rows.length, 409);
    for (const [index, row] of rows.entries()) {
      if (!permitted(row)) continue;
      check(Array.isArray(checks[index]), 409);
      const [id, checkedAt, restoredAt] = checks[index];
      check(id === row.id && (restoredAt == null || validTime(restoredAt)), 409);
      if (checkedAt === null) {
        errors.add(row.label + " is missing on the peer. A new transfer is queued.");
        failed(row);
      }
      else if (!validTime(checkedAt)) failed(row, 409);
      else receiptFor(row, checkedAt, restoredAt, false);
    }
  }
  function scrub(rows) {
    if (now() < scrubAfter) return;
    // At most one unchanged archive every five minutes. Changed files and
    // keys always bypass this budget, as do restores and explicit full tests.
    const oldest = rows.filter(row => cache.has(row)).sort((a, b) => cache.get(a).at - cache.get(b).at)[0];
    if (oldest && now() - cache.get(oldest).at >= 6 * hour) {
      scrubAfter = now() + 300000;
      return oldest;
    }
  }
  async function cycle(full) {
    revoked.clear();
    lastAttemptAt = now();
    errors = new Set();
    const due = full ? null : scrub(all());
    for (const rows of [incoming, outgoing]) for (const row of [...rows]) {
      try { await verify(rows, row, full || row === due); }
      catch { errors.add("Stored backup verification failed."); }
    }
    let list;
    try { list = await sources(); check(Array.isArray(list)); }
    catch {
      // A failed inventory cannot authorize a transfer or revoke earlier approvals.
      errors.add("Approved sources unavailable.");
      nextRunAt = now() + Math.min(60000, intervalMs);
      return;
    }
    try {
      if (list.warnings?.length) errors.add("Switchyard dashboard backup unavailable or failed its restore test.");
      if (Array.isArray(list.sourceErrors)) {
        for (const message of list.sourceErrors) if (typeof message === "string" && message.trim()) errors.add(message);
      }
      inventory.clear();
      for (const source of list) if (allowed(source?.id)) inventory.add(source?.id);
      for (const row of outgoing) retire(row, !inventory.has(row.sourceId));
      for (const source of list) {
        if (!allowed(source?.id)) continue;
        let label = "An approved snapshot";
        try {
          label = identity({ sourceId: source.id, label: source.label }).label;
          await capture(source);
        } catch (error) {
          errors.add(error.status === 507 ? "Backup storage quota reached." : label + " could not be verified.");
        }
      }
    } finally { await list.cleanup?.(); }
    const enabled = outgoing.filter(row => permitted(row) && row.healthy);
    const previous = enabled.filter(row => !row.pending);
    const blocked = new Set();
    for (const row of [...enabled].reverse()) {
      if (!permitted(row) || (!row.pending && !full) || blocked.has(row.sourceId)) continue;
      try { await send(row); }
      catch (error) {
        if (!permitted(row)) continue;
        failed(row, error.status);
        if (!error.status) blocked.add(row.sourceId);
      }
    }
    if (!full) {
      for (let i = 0; i < previous.length; i += batchSize) {
        const batch = previous.slice(i, i + batchSize).filter(permitted);
        if (!batch.length) continue;
        try { await probe(batch); }
        catch (error) {
          for (const row of batch) if (permitted(row)) recheck.add(row);
          if (batch.every(permitted) && (error.status || error instanceof SyntaxError)) errors.add("Peer backup receipt check failed.");
        }
      }
    }
    const retry = enabled.some(row => permitted(row) && (row.pending || recheck.has(row)));
    nextRunAt = now() + (retry ? Math.min(60000, intervalMs) : intervalMs);
  }
  async function tick({ force = false, full = false } = {}) {
    if (!active && (force || full || nextRunAt == null || now() >= nextRunAt)) {
      active = cycle(full).catch(() => errors.add("Backup storage unavailable.")).finally(() => { active = null; });
    }
    await active;
    return status();
  }

  async function upload(req) {
    const header = req.headers["x-backup"];
    check(typeof header === "string" && header.length <= 2048);
    const meta = metadata(JSON.parse(Buffer.from(header, "base64url")));
    check(req.headers["content-length"] === String(meta.size) && stat(inbound));
    check(!incoming.some(row => row.id === meta.id), 409);
    space(meta.size);
    return staging(async dir => {
      const file = join(dir, meta.name);
      const out = await open(file, "wx", 0o600);
      try {
        let left = meta.size;
        for await (const chunk of req) {
          left -= chunk.length;
          check(left >= 0, 413);
          await out.writeFile(chunk);
        }
        check(left === 0);
        await out.sync();
      } finally { await out.close(); }
      const verified = await archive("verify", inbound, "--archive", file);
      check(verified.sha256 === meta.id, 409);
      space(meta.size);
      const verifiedNow = now();
      save(incoming, { ...meta, verifiedAt: verifiedNow, healthy: true, files: verified.files, bytes: verified.bytes }, dir);
      receiveError = null;
      return { verified: true, id: meta.id, checkedAt: verifiedNow };
    });
  }
  async function route(req, path) {
    if (req.method === "POST" && path === "/backup/check") {
      const request = await json(req);
      if (Array.isArray(request.probe)) {
        const ids = request.probe;
        check(ids.length && ids.length <= batchSize && ids.every(id => typeof id === "string" && digest.test(id)));
        const checks = [];
        const rows = ids.map(id => incoming.find(row => row.id === id));
        const due = scrub(rows.filter(Boolean));
        for (const [i, row] of rows.entries()) {
          if (!row) { checks.push([ids[i], null]); continue; }
          try {
            await verify(incoming, row, row === due);
            checks.push([row.id, row.verifiedAt, row.lastRestoredAt ?? null]);
          } catch { checks.push([row.id, false]); }
        }
        return { checks };
      }
      const meta = metadata(request);
      const found = incoming.find(row => row.id === meta.id);
      if (!found) {
        space(meta.size);
        return { verified: false, needsKey: !stat(inbound) };
      }
      check(found.name === meta.name && found.size === meta.size, 409);
      await verify(incoming, found, true);
      receiveError = null;
      return { verified: true, id: meta.id, checkedAt: found.verifiedAt, lastRestoredAt: found.lastRestoredAt ?? null };
    }
    if (req.method === "PUT" && path === "/backup/key") {
      const { key } = await json(req);
      check(typeof key === "string" && digest.test(key) && key !== read(outbound, 64));
      if (!stat(inbound)) { check(!incoming.length, 409); write(inbound, key); }
      check(read(inbound, 64) === key, 409);
      return { saved: true };
    }
    if (req.method === "PUT" && path === "/backup/upload") {
      check(!uploading, 429);
      uploading = true;
      try { return await upload(req); }
      finally { uploading = false; }
    }
    check(false, 404);
  }
  async function handle(req, res, path) {
    let code = 200, body;
    try { body = await route(req, path); }
    catch (error) {
      code = error.status ?? 409;
      body = { verified: false };
      if (code === 507) receiveError = "Backup storage quota reached.";
      else if (path === "/backup/upload") receiveError = "Incoming backup failed verification.";
    }
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  }
  async function restore(id) {
    const row = incoming.find(item => item.id === id);
    check(row && digest.test(id), 404);
    await verify(incoming, row, true);
    const destination = join(restored, randomUUID());
    try {
      const result = await archive("restore", inbound, "--archive", pathOf(incoming, row), "--to", destination);
      check(result.sha256 === id);
      const paths = readdirSync(destination, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
      row.lastRestoredAt = now();
      save(incoming, row);
      return { id, directory: destination, files: result.files, bytes: result.bytes, paths };
    } catch { throw new Error("Could not restore a verified copy."); }
  }
  return { tick, status, handle, restore, revoke };
}
