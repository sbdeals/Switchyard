import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSessionStore } from "@/lib/agent-runtime/store";
import type { AgentSession } from "@/lib/agent-runtime/types";
import { all, closeDb, db, dbFile, notesTrouble, one, run, transaction } from "./db";
import { newId } from "./ids";
import { MIGRATIONS } from "./schema";

vi.mock("server-only", () => ({}));

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "switchyard-db-"));
  vi.stubEnv("SWITCHYARD_DB", "");
  vi.stubEnv("SWITCHYARD_DATA_DIR", path.join(folder, "data"));
});
afterEach(() => { closeDb(); vi.unstubAllEnvs(); vi.useRealTimers(); vi.restoreAllMocks(); rmSync(folder, { recursive: true, force: true }); });

describe("Switchyard's own database", () => {
  it("preserves existing Workbench sessions on the shared dashboard data volume", async () => {
    vi.stubEnv("SWITCHYARD_DATA_DIR", "");
    vi.stubEnv("SWITCHYARD_AGENT_KEY_FILE", path.join(folder, "agent-key.json"));
    vi.stubEnv("SWITCHYARD_AGENT_SESSIONS_DIR", "");
    vi.stubEnv("SWITCHYARD_SESSION_SECRET", "isolated-session-test");
    const cursor = { graphRevision: "rev", policyRevision: "1", sequence: 1, viewId: "view", snapshotId: "snapshot" };
    const session: AgentSession = {
      id: crypto.randomUUID(), projectId: "shop", environmentId: "dev", activeDriver: "codex-cli",
      createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", cursor, snapshots: [cursor],
      turns: [], resources: [], handoffs: [], approvals: [],
    };
    await new AgentSessionStore("owner").create(session);
    expect(dbFile()).toBe(path.join(folder, "switchyard.db"));
    run("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)", "name", '"Friday"', 1);
    closeDb();
    expect(existsSync(path.join(folder, "agent-sessions"))).toBe(true);
    expect(await new AgentSessionStore("owner").get(session.id)).toEqual(session);
    expect(one("SELECT value FROM settings WHERE key = 'name'")).toMatchObject({ value: '"Friday"' });
  });

  it("creates its folder and a file that only its own account can read", () => {
    db();
    expect(statSync(path.join(folder, "data", "switchyard.db")).mode & 0o777).toBe(0o600);
    expect(one<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(MIGRATIONS.length);
  });

  it("keeps what was written after it is closed and opened again", () => {
    run("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)", "name", '"Friday"', 1);
    closeDb();
    expect(all("SELECT key, value FROM settings")).toMatchObject([{ key: "name", value: '"Friday"' }]);
  });

  it("waits until the disk really has what it says is saved", () => {
    expect(one("PRAGMA synchronous")).toEqual({ synchronous: 2 }); // FULL: a power cut a moment later takes nothing back.
  });

  it("knows after an update what the engine calls the conversations from before", () => {
    const file = path.join(folder, "old.db");
    const old = new (process.getBuiltinModule("node:sqlite").DatabaseSync)(file);
    for (const step of MIGRATIONS.slice(0, 2)) old.exec(step);
    old.exec(`INSERT INTO conversations (id, title, source, engine_ref, created_at, updated_at) VALUES ('a', 'Hello', 'chat', 'local-1', 1, 1), ('b', 'New', 'chat', NULL, 1, 1); PRAGMA user_version = 2`);
    old.close();
    vi.stubEnv("SWITCHYARD_DB", file);
    expect(all("SELECT ref, conversation_id FROM engine_sessions")).toEqual([{ ref: "local-1", conversation_id: "a" }]);
  });

  it("refuses data from a newer version instead of damaging it", () => {
    db().exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
    closeDb();
    expect(() => db()).toThrow(/newer version of Switchyard/);
  });

  it("undoes everything when one step of a transaction fails", () => {
    expect(() => transaction(() => {
      run("INSERT INTO settings (key, value, updated_at) VALUES ('a', '1', 1)");
      run("INSERT INTO settings (key, value, updated_at) VALUES ('a', '2', 2)");
    })).toThrow();
    expect(all("SELECT * FROM settings")).toEqual([]);
  });

  it("makes ids that sort in the order they were made", () => {
    const ids = Array.from({ length: 500 }, () => newId("act", 1_700_000_000_000));
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(500);
  });
});

it.each([
  ["empty", (file: string) => { closeDb(); truncateSync(file, 0); }],
  ["gone", (file: string) => { closeDb(); rmSync(file); }],
  // What was written last is in the file beside it, and in the beginning that is everything.
  ["without its other half", (file: string) => { copyFileSync(file, `${file}.half`); closeDb(); renameSync(`${file}.half`, file); }],
])("notes that were used and are %s aren't new ones", (_, spoil) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  run("INSERT INTO settings (key, value, updated_at) VALUES ('name', '1', 1)");
  spoil(dbFile());
  expect(notesTrouble()).toBe("damaged");
  // They are, once somebody has put all of it aside, as the page says.
  closeDb();
  for (const name of readdirSync(path.dirname(dbFile()))) renameSync(path.join(path.dirname(dbFile()), name), path.join(folder, `${name}.damaged-1`));
  expect(notesTrouble()).toBeNull();
  closeDb();
  expect([notesTrouble(), all("SELECT * FROM settings")]).toEqual([null, []]);
});

describe("when the file is damaged, or can't be written", () => {
  const name = (key: string) => one<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)?.value;
  /** Enough in it for many pages. */
  const filled = () => {
    transaction(() => { for (let i = 0; i < 2000; i++) run("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 1)", `key ${i}`, "x".repeat(200)); });
    closeDb();
  };
  const spoil = (at: number, length: number) => { const file = openSync(dbFile(), "r+"); writeSync(file, Buffer.alloc(length, 0x5a), 0, length, at); closeSync(file); };
  beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });

  it.each([
    ["some pages of it", () => spoil(40 * 4096, 6 * 4096)],
    ["its beginning", () => spoil(0, 4096)],
    ["its end is missing", () => truncateSync(dbFile(), 10 * 4096)],
  ])("says so before anybody works with it: %s", (_, damage) => {
    filled();
    expect(notesTrouble()).toBeNull();
    closeDb();
    damage();
    const before = readFileSync(dbFile());
    expect(notesTrouble()).toBe("damaged");
    expect(() => name("key 1")).toThrow(expect.objectContaining({ name: "Refusal", status: 503, digest: "notes-damaged", message: expect.stringMatching(/^Switchyard's own notes are damaged\./) }));
    // Nobody made it worse.
    expect(readFileSync(dbFile()).equals(before)).toBe(true);
  });

  it("that happens while it is in use, too", () => {
    filled();
    expect(name("key 1")).toBeTruthy();
    spoil(4096, statSync(dbFile()).size - 4096);
    // What it has read already, it doesn't read from the disk again.
    db().exec("PRAGMA cache_size = 1; PRAGMA shrink_memory");
    expect(() => all("SELECT * FROM settings")).toThrow(/own notes are damaged/);
    expect(notesTrouble()).toBe("damaged");
  });

  it("nothing is lost quietly where nothing can be written", () => {
    filled();
    // Like a disk that can only be read: SQLite can't make the file beside it that it writes into.
    mkdirSync(`${dbFile()}-wal`);
    expect(notesTrouble()).toBe("unwritable");
    expect(() => run("DELETE FROM settings")).toThrow(/can't save anything/);
  });

  it("looks again after a while, and goes on when it is good", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    filled();
    copyFileSync(dbFile(), `${dbFile()}.good`);
    truncateSync(dbFile(), 10 * 4096);
    expect(notesTrouble()).toBe("damaged");
    copyFileSync(`${dbFile()}.good`, dbFile());
    expect(notesTrouble()).toBe("damaged");
    vi.setSystemTime(Date.now() + 31_000);
    expect(notesTrouble()).toBeNull();
    expect(name("key 1")).toBeTruthy();
  });

  it("a mistake in a question isn't damage, and a transaction that SQLite ended itself says why", () => {
    expect(() => all("SELECT * FROM nowhere")).toThrow(/no such table/);
    expect(notesTrouble()).toBeNull();
    // As when the disk is full.
    db().exec(`PRAGMA max_page_count = ${one<{ page_count: number }>("PRAGMA page_count")!.page_count}`);
    expect(() => transaction(() => { for (let i = 0; i < 500; i++) run("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 1)", `key ${i}`, "x".repeat(200)); })).toThrow(/disk is full/);
    expect(notesTrouble()).toBeNull();
  });

  it("begins where there is nothing yet", () => {
    expect(notesTrouble()).toBeNull();
    expect(existsSync(dbFile())).toBe(true);
  });
});
