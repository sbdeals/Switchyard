/**
 * Switchyard's own notebook: conversations, approvals, activity, settings.
 *
 * One SQLite file on the data volume, so it survives updates and restarts and
 * needs no other server. (Metrics and app logs stay in Postgres, see store.ts:
 * they are many small rows that may be lost; these are few and may not.)
 */
import "server-only";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { dataDir } from "./data-dir";
import { isDiskFull } from "./disk-full";
import { MIGRATIONS } from "./schema";

/** Why the file can't be used. "newer": a newer Switchyard has written it. */
export type Trouble = "damaged" | "unwritable" | "newer";
const WORDS: Record<Trouble, string> = {
  damaged: "Switchyard's own notes are damaged. Load this page again: it says how they come back.",
  unwritable: "Switchyard can't save anything, because its disk is full or has a problem.",
  newer: "This data was written by a newer version of Switchyard. Update Switchyard to use it.",
};
/** A Refusal, which routes show as it is (route.ts knows them by their name). By the digest pages know it: the words of an error never reach a browser. */
const refusal = (trouble: Trouble) => Object.assign(new Error(WORDS[trouble]), { name: "Refusal", status: 503, digest: `notes-${trouble}`, trouble });
/** A disk may come back. */
const AGAIN_MS = 30_000;

/** One connection per process, also across hot reloads, or what is wrong. */
const g = globalThis as unknown as { __switchyardDb?: { file: string; db: DatabaseSync } | { file: string; db: null; trouble: Trouble; at: number } };

function open(file: string): DatabaseSync {
  // Loaded by name at run time: bundlers and test runners do not know this module yet.
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new sqlite.DatabaseSync(file);
  try {
    if (file !== ":memory:") chmodSync(file, 0o600);
    // FULL: what is saved survives a power cut a moment later. Few rows are written, so nobody waits for it.
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    // A damaged page is only noticed by whoever reads it, and that can be days later.
    const { quick_check } = db.prepare("PRAGMA quick_check(1)").get() as { quick_check: string };
    if (quick_check !== "ok") throw Object.assign(new Error(quick_check), { errcode: CORRUPT });
    // It lies there since the notes were used first. An empty file, or one that has lost the "-wal" beside it, isn't a beginning then.
    const used = `${file}.used`;
    migrate(db, existsSync(used));
    // On a full disk it is made the next time.
    if (file !== ":memory:") try { writeFileSync(used, ""); } catch {}
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function migrate(db: DatabaseSync, used: boolean): void {
  const { user_version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  if (user_version > MIGRATIONS.length) throw refusal("newer");
  if (used && !user_version) throw refusal("damaged");
  for (let step = user_version; step < MIGRATIONS.length; step++) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(MIGRATIONS[step]);
      db.exec(`PRAGMA user_version = ${step + 1}`);
      db.exec("COMMIT");
    } catch (error) {
      rollBack(db);
      throw error;
    }
  }
  // One small write, to know now whether anything can be saved. On a full disk there is still a lot to read, and room to make.
  try { db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`); } catch (error) { if (!isDiskFull(error)) throw error; }
}

/** When the disk is full or damaged, SQLite has done it already. */
function rollBack(db: DatabaseSync): void {
  if (db.isOpen && db.isTransaction) db.exec("ROLLBACK");
}

// https://sqlite.org/rescode.html
const CORRUPT = 11;
const DAMAGED = [CORRUPT, 26 /* not a database */];
const UNWRITABLE = [3 /* no permission */, 8 /* read-only */, 10 /* input or output */, 14 /* can't open */, "EROFS", "EACCES", "EPERM", "EIO"];

function troubleIn(error: unknown): Trouble | null {
  const { trouble, errcode = 0, code = "" } = error as { trouble?: Trouble; errcode?: number; code?: string };
  // The lower byte is the kind of it.
  return trouble ?? (DAMAGED.includes(errcode & 255) ? "damaged" : UNWRITABLE.includes(errcode & 255) || UNWRITABLE.includes(code) ? "unwritable" : null);
}

export function dbFile(): string {
  return process.env.SWITCHYARD_DB?.trim() || path.join(/*turbopackIgnore: true*/ dataDir(), "switchyard.db");
}

export function db(): DatabaseSync {
  const file = dbFile();
  const now = g.__switchyardDb;
  if (now?.file === file) {
    if (now.db) return now.db;
    if (Date.now() - now.at < AGAIN_MS) throw refusal(now.trouble);
  }
  closeDb();
  try {
    const opened = open(file);
    g.__switchyardDb = { file, db: opened };
    return opened;
  } catch (error) {
    const trouble = troubleIn(error);
    if (!trouble) throw error;
    console.error("[notes]", error instanceof Error ? error.message : error);
    g.__switchyardDb = { file, db: null, trouble, at: Date.now() };
    throw refusal(trouble);
  }
}

/** Whether Switchyard can work with its own notes. Null: it can. */
export function notesTrouble(): Trouble | null {
  try { db(); } catch (error) { return troubleIn(error); }
  return null;
}

/** For tests and for a restore: the next call opens the file again. */
export function closeDb(): void {
  g.__switchyardDb?.db?.close();
  g.__switchyardDb = undefined;
}

/** If something is wrong with the file, it is opened and looked at once more, and that says so. */
function watched<T>(work: (db: DatabaseSync) => T): T {
  const connection = db();
  try {
    return work(connection);
  } catch (error) {
    if (troubleIn(error) && connection.isOpen && !connection.isTransaction) { closeDb(); db(); }
    throw error;
  }
}

export function all<T>(sql: string, ...values: SQLInputValue[]): T[] {
  return watched((db) => db.prepare(sql).all(...values) as T[]);
}

export function one<T>(sql: string, ...values: SQLInputValue[]): T | undefined {
  return watched((db) => db.prepare(sql).get(...values) as T | undefined);
}

/** How many rows changed. */
export function run(sql: string, ...values: SQLInputValue[]): number {
  return watched((db) => Number(db.prepare(sql).run(...values).changes));
}

/** What was deleted or written over is still in the gaps of the file, and in every copy of it. Written anew, it has none. */
export function leaveNoGaps(): void {
  db().exec("VACUUM; PRAGMA wal_checkpoint(TRUNCATE)");
}

/** All or nothing. `work` must not wait for anything: other requests share this connection. */
export function transaction<T>(work: () => T): T {
  return watched((db) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      rollBack(db);
      throw error;
    }
  });
}
