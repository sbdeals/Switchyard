// Two trusted, authenticated devices. Neither can submit commands, file paths
// to open or state-changing tasks. A network partition can repeat computation,
// so each pure result has a stable key (job digest, part number).
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { parentPort, Worker, workerData } from "node:worker_threads";

const COUNTS = new Map([[1_000_000, 78498], [10_000_000, 664579], [100_000_000, 5761455]]);
const LOST_MS = 5000;
const sha256 = data => createHash("sha256").update(data).digest("hex");
const validSlots = value => Number.isInteger(value) && value > 0 && value <= 32;
const requireValid = (ok, message = "Invalid job data.") => {
  if (!ok) throw Object.assign(new Error(message), { status: 400, publicMessage: message });
};

// Segmented sieve over [from, to). Workers share no mutable state.
function primes(from, to) {
  const composite = new Uint8Array(to - from);
  const base = new Uint8Array(Math.ceil(Math.sqrt(to)));
  for (let p = 2; p * p < to; p++) {
    if (base[p]) continue;
    for (let n = p * p; n < base.length; n += p) base[n] = 1;
    for (let n = Math.max(p * p, Math.ceil(from / p) * p); n < to; n += p) composite[n - from] = 1;
  }
  let count = 0;
  for (const bit of composite) count += 1 - bit;
  return count;
}

if (parentPort && workerData?.switchyardPart) {
  const { from, to, data } = workerData.switchyardPart;
  parentPort.postMessage(data === undefined ? primes(from, to) : sha256(Buffer.from(data, "base64")));
}

function manifest(files) {
  requireValid(Array.isArray(files) && files.length > 0 && files.length <= 128, "Choose 1 to 128 files.");
  let size = 0;
  const names = new Set();
  return files.map(file => {
    const { name, data, sha256: expected } = file ?? {};
    requireValid(typeof name === "string" && name.length <= 180 && !/[\p{Cc}\\:]/u.test(name)
      && name.split("/").every(part => part && part !== "." && part !== "..") && !names.has(name),
      "Use distinct relative file names.");
    names.add(name);
    requireValid(typeof expected === "string" && /^[a-f0-9]{64}$/i.test(expected), "Include an expected SHA-256 for each file.");
    requireValid(typeof data === "string" && data.length <= 1_398_104, "Supply file bytes as base64.");
    const bytes = Buffer.from(data, "base64");
    requireValid(bytes.toString("base64") === data, "Invalid base64 file data.");
    requireValid((size += bytes.length) <= 1024 * 1024, "Choose at most 1 MiB of files.");
    return { name, data, sha256: expected.toLowerCase() };
  });
}

function definition(input) {
  const { nonce, origin, createdAt, first, second, kind, limit } = input;
  requireValid(typeof nonce === "string" && /^[a-f0-9-]{36}$/.test(nonce)
    && Number.isSafeInteger(createdAt) && createdAt >= 0 && validSlots(first) && validSlots(second));
  const spec = { nonce, origin, createdAt, first, second, kind };
  if (kind === "verify") return { ...spec, files: manifest(input.files) };
  requireValid(kind === "primes" && COUNTS.has(limit), "Choose a file check or a prime limit of 1, 10 or 100 million.");
  return { ...spec, limit };
}

function partCount(spec) {
  if (spec.kind === "verify") return spec.files.length;
  return (spec.first + spec.second) * (spec.limit === 1e6 ? 2 : spec.limit === 1e7 ? 4 : 12);
}

function task(spec, index) {
  if (spec.kind === "verify") return { data: spec.files[index].data };
  const boundary = i => 2 + Math.floor(i * (spec.limit - 1) / partCount(spec));
  return { from: boundary(index), to: boundary(index + 1) };
}

async function readJson(stream, max) {
  let size = 0;
  const chunks = [];
  for await (const chunk of stream) {
    requireValid((size += chunk.length) <= max);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function createJobs({ root, selfId, peerId, slots, peerSlots, remote, now = Date.now }) {
  requireValid(selfId && peerId && selfId !== peerId && validSlots(slots) && validSlots(peerSlots));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const path = join(root, "jobs.sqlite");
  const existing = lstatSync(path, { throwIfNoEntry: false });
  requireValid(lstatSync(root).isDirectory() && (!existing || (existing.isFile() && existing.nlink === 1)), "Invalid job storage.");
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(path);
  // A new pairing must never inherit the previous peer's pending work.
  const pair = JSON.stringify([selfId, peerId]);
  db.exec(`PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS jobs(pair TEXT, id TEXT, spec TEXT, progress TEXT, PRIMARY KEY(pair,id))`);
  const insert = db.prepare("INSERT INTO jobs VALUES(?,?,?,?)");
  const update = db.prepare("UPDATE jobs SET progress=?, spec=COALESCE(?,spec) WHERE pair=? AND id=?");
  const retire = db.prepare("UPDATE jobs SET progress=NULL, spec=NULL WHERE pair=? AND id=?");
  const jobs = new Map();
  const workers = new Set();
  const lifetime = new AbortController();
  let ticking;
  for (const row of db.prepare("SELECT * FROM jobs WHERE pair=? AND spec IS NOT NULL").all(pair)) {
    jobs.set(row.id, { id: row.id, spec: JSON.parse(row.spec), ...JSON.parse(row.progress), contact: now() });
  }
  const finished = j => j.conflict || j.parts.every(Boolean);
  const settled = j => finished(j) && j.ack;
  const other = id => id === selfId ? peerId : selfId;
  function assigned({ spec }, i) {
    // Exchange the second origin slot with the first peer slot so even a
    // two-file manifest uses two machines. Keep the full wave proportional.
    const offset = i % (spec.first + spec.second);
    if (spec.kind === "verify" && spec.first > 1) {
      if (offset === 1) return other(spec.origin);
      if (offset === spec.first) return spec.origin;
    }
    return offset < spec.first ? spec.origin : other(spec.origin);
  }

  function add(spec, id) {
    // Reserve room for work started at the other end during a partition.
    const pending = [...jobs.values()].filter(j => j.spec.origin === spec.origin && !settled(j));
    requireValid(pending.length < 4, "Wait for earlier jobs to finish syncing.");
    // Keep the digest of archived jobs to reject replay of old manifests.
    if (jobs.size >= 32) {
      const oldest = [...jobs.values()].filter(settled).sort((a, b) => a.spec.createdAt - b.spec.createdAt)[0];
      retire.run(pair, oldest.id);
      jobs.delete(oldest.id);
    }
    const progress = { parts: Array(partCount(spec)).fill(null), replicated: false, ack: false, conflict: false };
    const j = { id, spec, ...progress, contact: now() };
    insert.run(pair, id, JSON.stringify(spec), JSON.stringify(progress));
    jobs.set(id, j);
    return j;
  }

  // Persist before advertising a result or releasing its worker slot. Once
  // both hosts have the final record they only need names and hashes.
  function save(j, progress) {
    const strip = settled(progress) && j.spec.files?.[0].data !== undefined;
    const spec = strip ? { ...j.spec, files: j.spec.files.map(({ name, sha256 }) => ({ name, sha256 })) } : null;
    update.run(JSON.stringify(progress), spec && JSON.stringify(spec), pair, j.id);
    Object.assign(j, progress);
    if (spec) j.spec = spec;
  }

  function validate(j, parts) {
    requireValid(Array.isArray(parts) && parts.length === partCount(j.spec));
    parts.forEach((part, i) => {
      if (part === null) return;
      requireValid(Array.isArray(part) && part.length === 2 && [selfId, peerId].includes(part[0]));
      const value = part[1];
      if (j.spec.files) requireValid(typeof value === "string" && /^[0-9a-f]{64}$/.test(value));
      else {
        const { from, to } = task(j.spec, i);
        requireValid(Number.isInteger(value) && value >= 0 && value <= to - from);
      }
    });
  }

  // A merge is monotonic. Never overwrite a conflicting value or count two
  // copies of a part. On a tie credit its designated device on both sides.
  function merge(j, incoming, local = false) {
    let changed = false;
    let conflict = j.conflict || incoming.conflict;
    const parts = j.parts.map((stored, i) => {
      const next = incoming.parts[i];
      if (!next) return stored;
      if (stored && stored[1] !== next[1]) { conflict = true; return stored; }
      if (stored && (stored[0] === next[0] || stored[0] === assigned(j, i))) return stored;
      changed = true;
      return next;
    });
    if (j.spec.kind === "primes" && parts.every(Boolean) && parts.reduce((sum, p) => sum + p[1], 0) !== COUNTS.get(j.spec.limit)) conflict = true;
    const replicated = j.replicated || !local;
    const ack = !local && (conflict ? incoming.conflict : parts.every((p, i) => p && p[0] === incoming.parts[i]?.[0]));
    if (!local) j.contact = now();
    if (!changed && j.ack && conflict === j.conflict) return;
    if (changed || conflict !== j.conflict || replicated !== j.replicated || ack !== j.ack) save(j, { parts, conflict, replicated, ack });
  }

  const snapshot = j => ({ id: j.id, parts: j.parts, conflict: j.conflict });
  async function sync(j) {
    let response, reply;
    try {
      response = await remote("/jobs/sync", {
        method: "POST", redirect: "error", headers: { "content-type": "application/json" },
        signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(1800)]),
        body: JSON.stringify({ ...snapshot(j), spec: !j.replicated && j.spec.origin === selfId ? j.spec : undefined }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return;
      }
      reply = await readJson(response.body, 256 * 1024);
      requireValid(reply.id === j.id && typeof reply.conflict === "boolean");
      validate(j, reply.parts);
    } catch { return; } // No valid contact. The lease will expire.
    if (!lifetime.signal.aborted) merge(j, reply);
  }

  async function handle(req, res, path) {
    function send(code, body) {
      res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    }
    if (path !== "/jobs/sync" || req.method !== "POST") return send(404, { error: "Unknown operation" });
    try {
      const body = await readJson(req, 2 * 1024 * 1024);
      if (lifetime.signal.aborted) return send(503, { error: "Work is paused." });
      requireValid(typeof body.conflict === "boolean" && typeof body.id === "string");
      let j = jobs.get(body.id);
      if (!j) {
        requireValid(body.spec?.origin === peerId);
        const spec = definition(body.spec);
        requireValid(sha256(JSON.stringify(spec)) === body.id);
        validate({ spec }, body.parts);
        requireValid(body.parts.every(p => !p || p[0] === peerId));
        if (db.prepare("SELECT 1 FROM jobs WHERE pair=? AND id=?").get(pair, body.id)) return send(409, { error: "Archived job." });
        j = add(spec, body.id);
      } else validate(j, body.parts);
      merge(j, body);
      return send(200, snapshot(j));
    } catch (error) {
      return send(error.status ?? (error instanceof SyntaxError ? 400 : 500), { error: "Cannot accept this checkpoint." });
    }
  }

  function run(j, index) {
    const worker = new Worker(new URL(import.meta.url), { workerData: { switchyardPart: task(j.spec, index) }, execArgv: [] });
    workers.add(worker);
    return new Promise((resolve, reject) => {
      worker.once("message", value => {
        if (lifetime.signal.aborted || finished(j)) return;
        try {
          const parts = [];
          parts[index] = [selfId, value];
          merge(j, { parts, conflict: false }, true);
        } catch (error) { reject(error); }
      });
      worker.once("error", reject);
      worker.once("exit", () => { workers.delete(worker); resolve(); });
    });
  }

  async function step() {
    const pending = [...jobs.values()].filter(j => !settled(j));
    await Promise.all(pending.map(sync));
    if (lifetime.signal.aborted) return;
    const queue = pending.filter(j => !finished(j)).map(j => ({
      j, indices: j.parts.flatMap((p, i) => !p && (assigned(j, i) === selfId || now() - j.contact >= LOST_MS) ? [i] : []),
    }));
    const batch = [];
    while (batch.length < slots && queue.length) {
      const entry = queue.shift();
      if (entry.indices.length) batch.push(run(entry.j, entry.indices.shift()));
      if (entry.indices.length) queue.push(entry);
    }
    const failure = (await Promise.allSettled(batch)).find(r => r.status === "rejected");
    if (failure) throw failure.reason;
    if (!lifetime.signal.aborted) await Promise.all(pending.filter(j => !settled(j) && j.replicated && now() - j.contact < LOST_MS).map(sync));
  }
  function tick() {
    if (lifetime.signal.aborted) return Promise.resolve();
    return ticking ??= step().finally(() => { ticking = undefined; });
  }

  function summary(j) {
    const { id, spec, parts, replicated } = j;
    const { origin, createdAt, kind, limit } = spec;
    const byDevice = { [selfId]: 0, [peerId]: 0 };
    let takeovers = 0, completed = 0;
    parts.forEach((p, i) => {
      if (!p) return;
      completed++;
      byDevice[p[0]]++;
      if (p[0] !== assigned(j, i)) takeovers++;
    });
    const state = j.conflict ? "conflict" : finished(j) ? "done" : completed ? "running" : "queued";
    const result = { id, origin, createdAt, kind, state, total: parts.length, completed, byDevice, takeovers, replicated };
    if (kind === "primes") result.limit = limit;
    if (state === "done") {
      if (kind === "primes") {
        result.count = parts.reduce((sum, part) => sum + part[1], 0);
        result.verified = result.count === COUNTS.get(limit);
      } else {
        result.files = spec.files.map(({ name, sha256 }, i) => ({ name, sha256: parts[i][1], ok: parts[i][1] === sha256 }));
        result.verified = result.files.every(file => file.ok);
      }
    }
    return result;
  }
  function status() {
    const records = [...jobs.values()].sort((a, b) => b.spec.createdAt - a.spec.createdAt);
    return { slots, running: records.filter(j => !finished(j)).length, busy: workers.size, jobs: records.map(summary) };
  }
  async function start(body = {}) {
    const allowed = body?.kind === "verify" ? ["kind", "files"] : ["kind", "limit"];
    requireValid(!lifetime.signal.aborted && body && typeof body === "object" && !Array.isArray(body)
      && Object.keys(body).every(key => allowed.includes(key)));
    const spec = definition({ nonce: randomUUID(), origin: selfId, createdAt: now(), first: slots, second: peerSlots,
      kind: body.kind ?? "primes", limit: body.limit ?? 100_000_000, files: body.files });
    const j = add(spec, sha256(JSON.stringify(spec)));
    await sync(j);
    return summary(j);
  }
  async function close() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    await Promise.allSettled([...workers].map(w => w.terminate()).concat(ticking));
    db.close();
  }
  return { tick, start, status, handle, close };
}
