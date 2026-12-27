/**
 * Server-side JSON documents keyed by feature and authorized actor scope.
 * Callers must authorize before accessing state and return only safe projections.
 * Without a configured Postgres store, documents last for this process only.
 */
import "server-only";
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { Pool } from "pg";

interface Memory {
  rows: Map<string, Buffer>;
  locks: Map<string, Promise<void>>;
  key: Buffer;
}

// Next can load the same module through separate route bundles in development.
const runtime = globalThis as typeof globalThis & { __switchyardPlatform?: Memory };
const memory = runtime.__switchyardPlatform ??= {
  rows: new Map(), locks: new Map(), key: randomBytes(32),
};

function checked(value: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.:-]{1,256}$/.test(value)) {
    throw new Error("Invalid platform state key.");
  }
  return value;
}

function key(): Buffer {
  const secret = process.env.SWITCHYARD_SESSION_SECRET;
  if (secret) return createHmac("sha256", secret).update("switchyard/platform/state/v1").digest();
  if (!process.env.SWITCHYARD_STORE_URL) return memory.key;
  throw new Error("Missing platform encryption key.");
}

// Bind each envelope to its row. A copied ciphertext cannot cross account or
// feature boundaries. Keep the session cookie format and its key independent.
function seal(id: string, value: unknown): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  cipher.setAAD(Buffer.from(id));
  const bytes = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
}

function open<T>(id: string, bytes: Buffer): T {
  const cipher = createDecipheriv("aes-256-gcm", key(), bytes.subarray(0, 12));
  cipher.setAAD(Buffer.from(id));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8"));
}

// Never forward connection details, driver errors or parser excerpts. Domain
// errors thrown by the mutation itself are handled by the calling route.
async function storage<T>(fn: () => T | Promise<T>): Promise<T> {
  try { return await fn(); }
  catch { throw new Error("Platform storage is unavailable."); }
}

let pool: Pool | undefined;
let setup: Promise<Pool> | undefined;
async function database(): Promise<Pool> {
  if (!pool) {
    pool = new Pool({ connectionString: process.env.SWITCHYARD_STORE_URL, max: 4, connectionTimeoutMillis: 5000 });
    pool.on("error", () => console.warn("[platform] Storage connection lost."));
  }
  const db = pool;
  return setup ??= db.query(`
    CREATE TABLE IF NOT EXISTS platform_state (
      namespace text NOT NULL,
      scope text NOT NULL,
      envelope bytea NOT NULL,
      PRIMARY KEY (namespace, scope)
    )`).then(() => db).catch((error) => {
    setup = undefined;
    throw error;
  });
}

const select = "SELECT envelope FROM platform_state WHERE namespace = $1 AND scope = $2";

/** Reads see a committed snapshot. Missing documents are not persisted by reads. */
export async function readState<T>(namespace: string, scope: string, initial: () => T): Promise<T> {
  const id = `${checked(namespace)}/${checked(scope)}`;
  return storage(async () => {
    if (!process.env.SWITCHYARD_STORE_URL) {
      const bytes = memory.rows.get(id);
      return bytes ? open<T>(id, bytes) : structuredClone(initial());
    }
    const result = await (await database()).query<{ envelope: Buffer }>(select, [namespace, scope]);
    return result.rows.length ? open<T>(id, result.rows[0].envelope) : structuredClone(initial());
  });
}

/** Background schedulers only. Never expose this cross-account index to clients. */
export async function listScopes(namespace: string): Promise<string[]> {
  const prefix = `${checked(namespace)}/`;
  return storage(async () => {
    if (!process.env.SWITCHYARD_STORE_URL) {
      return [...memory.rows.keys()].filter(id => id.startsWith(prefix)).map(id => id.slice(prefix.length)).sort();
    }
    const result = await (await database()).query<{ scope: string }>(
      "SELECT scope FROM platform_state WHERE namespace = $1 ORDER BY scope", [namespace],
    );
    return result.rows.map(row => checked(row.scope));
  });
}

/** Serializes writers per row, including the first insert. Keep callbacks short
 * and avoid nested updates. Throwing discards the draft and releases the lock. */
export async function updateState<T, R>(
  namespace: string, scope: string, initial: () => T, fn: (draft: T) => R | Promise<R>,
): Promise<R> {
  const id = `${checked(namespace)}/${checked(scope)}`;
  if (!process.env.SWITCHYARD_STORE_URL) {
    const previous = memory.locks.get(id);
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    memory.locks.set(id, current);
    await previous;
    try {
      const draft = await readState(namespace, scope, initial);
      const result = await fn(draft);
      memory.rows.set(id, await storage(() => seal(id, draft)));
      return result;
    } finally {
      release();
      if (memory.locks.get(id) === current) memory.locks.delete(id);
    }
  }

  const client = await storage(async () => (await database()).connect());
  const params = [namespace, scope];
  let discard = false;
  try {
    const draft = await storage(async () => {
      await client.query("BEGIN");
      // An uncommitted insert reserves a new key. Competing creators wait
      // here, then lock the committed row before reading its current contents.
      const inserted = await client.query(
        "INSERT INTO platform_state (namespace, scope, envelope) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        [...params, Buffer.alloc(0)],
      );
      if (inserted.rowCount) {
        key(); // Fail before the callback when the store cannot be encrypted.
        return structuredClone(initial());
      }
      const result = await client.query<{ envelope: Buffer }>(`${select} FOR UPDATE`, params);
      return open<T>(id, result.rows[0].envelope);
    });
    const result = await fn(draft);
    await storage(async () => {
      await client.query(
        "UPDATE platform_state SET envelope = $3 WHERE namespace = $1 AND scope = $2",
        [...params, seal(id, draft)],
      );
      await client.query("COMMIT");
    });
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); }
    catch { discard = true; }
    throw error;
  } finally {
    client.release(discard);
  }
}
