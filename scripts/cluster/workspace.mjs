// Only the paired host's authenticated transport may dispatch /workspace/sync.
// Each device appends to its own history, even offline. A peer can acknowledge
// our notes and send its own, but can never edit, remove or create ours.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const ROUTE = "/workspace/sync";
const CAPACITY = 1024, TEXT_BYTES = 2048, PAGE = 32, MAX_BODY = 160 * 1024;
const EMPTY = { seq: 0, id: "" };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
const jsonType = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
const validText = text => typeof text === "string" && text.length <= TEXT_BYTES && text.isWellFormed()
  && text.trim().length > 0 && Buffer.byteLength(text) <= TEXT_BYTES && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text);
const shape = (item, keys) => item && typeof item === "object" && !Array.isArray(item)
  && Object.keys(item).length === keys.length && keys.every(key => Object.hasOwn(item, key));
const cursor = item => shape(item, ["seq", "id"]) && Number.isInteger(item.seq) && item.seq >= 0
  && item.seq <= CAPACITY && typeof item.id === "string" && (item.seq === 0 ? item.id === "" : digest.test(item.id));

function check(condition, status = 400, message = "Invalid workspace request.") {
  if (!condition) throw Object.assign(new Error(message), { status, publicMessage: message });
}
function matches(condition) {
  check(condition, 409, "Workspace histories disagree. Neither copy was replaced.");
}

// IDs commit to the pair, position, preceding note and exact content. Identity
// authentication comes from the host, not from the checksum.
function noteId({ origin, seq, text, createdAt }, destination, previous) {
  return createHash("sha256").update(JSON.stringify(["workspace-v1", origin, destination, seq, previous, createdAt, text])).digest("hex");
}

async function readJson(body) {
  check(body);
  const buffer = Buffer.alloc(MAX_BODY);
  let used = 0;
  for await (const part of body.iterator?.({ destroyOnReturn: false }) ?? body) {
    const bytes = typeof part === "string" ? Buffer.from(part) : part;
    check(used + bytes.byteLength <= MAX_BODY, 413);
    buffer.set(bytes, used);
    used += bytes.byteLength;
  }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, used))); }
  catch { check(false); }
}

export function createWorkspace({ root, selfId, peerId, remote }) {
  check([selfId, peerId].every(id => typeof id === "string" && uuid.test(id)) && selfId !== peerId);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  check(lstatSync(root).isDirectory());
  const path = join(root, "workspace.db");
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const file = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (file) check(file.isFile() && file.nlink === 1);
    else if (!suffix) writeFileSync(path, "", { mode: 0o600, flag: "wx" });
  }
  const db = new DatabaseSync(path, { timeout: 1000, defensive: true });
  const life = new AbortController();
  let active, receiving = false, acknowledged = 0;

  function transaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }
  const tip = origin => db.prepare("SELECT seq,id FROM notes WHERE origin=? ORDER BY seq DESC LIMIT 1").get(origin) ?? EMPTY;
  const at = (origin, seq) => seq === 0 ? EMPTY : db.prepare("SELECT id FROM notes WHERE origin=? AND seq=?").get(origin, seq);
  const insert = note => db.prepare("INSERT INTO notes (origin,seq,id,createdAt,text) VALUES (?,?,?,?,?)")
    .run(note.origin, note.seq, note.id, note.createdAt, note.text);

  function verify(note, origin, previous) {
    check(shape(note, ["id", "origin", "seq", "createdAt", "text"]) && note.origin === origin
      && Number.isInteger(note.seq) && note.seq >= 1 && note.seq <= CAPACITY
      && Number.isSafeInteger(note.createdAt) && note.createdAt >= 0 && note.createdAt <= 8640000000000000
      && validText(note.text));
    matches(previous && note.id === noteId(note, origin === selfId ? peerId : selfId, previous.id));
  }

  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA max_page_count=8192");
    transaction(() => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
        db.exec("CREATE TABLE pair (self TEXT NOT NULL, peer TEXT NOT NULL) STRICT;" +
          "CREATE TABLE notes (origin TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL UNIQUE, " +
          "createdAt INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY(origin,seq)) STRICT");
        db.prepare("INSERT INTO pair VALUES (?,?)").run(selfId, peerId);
      }
      const pair = db.prepare("SELECT self,peer FROM pair").get();
      matches(pair?.self === selfId && pair.peer === peerId);
      const heads = new Map([[selfId, EMPTY], [peerId, EMPTY]]);
      for (const row of db.prepare("SELECT * FROM notes ORDER BY origin,seq").iterate()) {
        const previous = heads.get(row.origin);
        matches(previous && row.seq === previous.seq + 1);
        verify(row, row.origin, previous);
        heads.set(row.origin, row);
      }
    });
  } catch (error) {
    db.close();
    throw error;
  }

  function notes() {
    return db.prepare("SELECT id,text,origin,createdAt FROM notes ORDER BY createdAt DESC,origin,seq DESC").all().map(row => ({ ...row }));
  }
  function add(text) {
    check(validText(text), 400, "Enter a note of up to 2,048 UTF-8 bytes.");
    return transaction(() => {
      const previous = tip(selfId);
      check(previous.seq < CAPACITY, 507, "This device's workspace is full. All existing notes are retained.");
      const note = { origin: selfId, seq: previous.seq + 1, text, createdAt: Date.now() };
      const id = noteId(note, peerId, previous.id);
      insert({ ...note, id });
      return { id, origin: selfId, text, createdAt: note.createdAt };
    });
  }

  function page(after) {
    return {
      from: selfId, to: peerId, head: tip(selfId), receipt: tip(peerId),
      entries: db.prepare("SELECT id,origin,seq,createdAt,text FROM notes WHERE origin=? AND seq>? ORDER BY seq LIMIT ?").all(selfId, after, PAGE),
    };
  }

  // A transaction accepts the whole page or none. On restart the first page
  // may overlap prior deliveries. An exact duplicate is a successful delivery.
  function receive(packet) {
    check(shape(packet, ["from", "to", "head", "receipt", "entries"]) && packet.from === peerId && packet.to === selfId);
    const { head, receipt, entries } = packet;
    check(cursor(head) && cursor(receipt) && Array.isArray(entries) && entries.length <= PAGE);
    matches(at(selfId, receipt.seq)?.id === receipt.id);
    let previous;
    for (const note of entries) {
      check(note && Number.isInteger(note.seq) && note.seq > 0 && note.seq <= head.seq);
      if (previous) matches(note.seq === previous.seq + 1);
      verify(note, peerId, previous ?? at(peerId, note.seq - 1));
      const existing = at(peerId, note.seq);
      if (existing) matches(existing.id === note.id);
      else insert(note);
      previous = note;
    }
    const received = tip(peerId);
    if (head.seq <= received.seq) matches(at(peerId, head.seq)?.id === head.id);
    else matches(entries.length === PAGE);
    return received.seq;
  }

  async function synchronize() {
    life.signal.throwIfAborted();
    const outgoing = page(acknowledged);
    const response = await remote(ROUTE, {
      method: "POST", redirect: "error", headers: { "content-type": "application/json" },
      body: JSON.stringify(outgoing), signal: AbortSignal.any([life.signal, AbortSignal.timeout(5000)]),
    });
    if (response.status !== 200 || response.redirected || !jsonType.test(response.headers.get("content-type"))) {
      void response.body?.cancel().catch(() => {});
      matches(response.status !== 409);
      check(false, 502, "Workspace synchronization failed.");
    }
    const incoming = await readJson(response.body);
    life.signal.throwIfAborted();
    const received = transaction(() => {
      const count = receive(incoming);
      matches(incoming.receipt.seq >= (outgoing.entries.at(-1)?.seq ?? acknowledged));
      // A newer inbound exchange can finish while this reply is in flight.
      matches(incoming.head.seq >= outgoing.receipt.seq);
      return count;
    });
    acknowledged = incoming.receipt.seq;
    const pending = tip(selfId).seq - acknowledged + Math.max(0, incoming.head.seq - received);
    return { synced: pending === 0, pending };
  }

  function tick() {
    return active ??= synchronize().catch(error => {
      acknowledged = 0;
      throw error;
    }).finally(() => { active = undefined; });
  }

  async function handle(req, res, path) {
    const send = (code, body) => {
      if (res.destroyed) return;
      res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      res.end(JSON.stringify(body));
    };
    if (path !== ROUTE || req.method !== "POST") return send(404, { error: "Unknown workspace route." });
    if (["origin", "referer", "sec-fetch-site"].some(key => key in req.headers)) return send(403, { error: "Browser requests disabled." });
    if (req.headers["content-encoding"] || !jsonType.test(req.headers["content-type"])) return send(415, { error: "Expected UTF-8 JSON." });
    if (life.signal.aborted) return send(503, { error: "Workspace closed." });
    if (receiving) return send(429, { error: "Workspace busy." });
    receiving = true;
    const stop = () => req.destroy();
    const timer = setTimeout(stop, 10_000).unref();
    life.signal.addEventListener("abort", stop, { once: true });
    try {
      check(!(Number(req.headers["content-length"]) > MAX_BODY), 413);
      const packet = await readJson(req);
      life.signal.throwIfAborted();
      const reply = transaction(() => {
        receive(packet);
        return page(packet.receipt.seq);
      });
      send(200, reply);
    } catch (error) {
      if (req.complete === false) res.setHeader("connection", "close");
      send(error.status ?? 500, { error: "Workspace exchange rejected." });
    } finally {
      clearTimeout(timer);
      life.signal.removeEventListener("abort", stop);
      receiving = false;
    }
  }

  function close() {
    if (life.signal.aborted) return;
    life.abort();
    db.close();
  }
  return { notes, tick, add, handle, close };
}
