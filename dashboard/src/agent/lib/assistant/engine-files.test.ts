/** The script is the real one, and so is the database. Only the box is pretended: here, it runs in a temporary folder. */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { START } from "./engine-files";

let root = "";
const at = (name: string) => path.join(root, name);
/** Gives back what the engine sees when it starts. */
const start = (problem = "") => {
  const { stdout, stderr } = spawnSync("sh", ["-c", START.replaceAll(/\/(?=opt\/|etc\/)/g, `${root}/`), "sh", "gateway", "run"], { encoding: "utf8" });
  expect(stderr).toContain(problem);
  if (!problem) expect(stderr).toBe("");
  return stdout;
};
/** Runs it against the engine's file, and leaves it as the engine does when it is ended from outside. */
const inEngine = <T>(work: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(at("opt/data/state.db")); try { return work(db); } finally { db.close(); } };
const holds = (word: string) => readdirSync(root, { recursive: true, withFileTypes: true }).filter((one) => one.isFile())
  .map((one) => path.join(one.parentPath, one.name)).filter((file) => readFileSync(file).toString("latin1").toLowerCase().includes(word)).map((file) => path.relative(at("opt/data"), file));

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "engine-files-"));
  for (const folder of ["etc/hermes", "opt/hermes/docker", "opt/data/logs"]) mkdirSync(at(folder), { recursive: true });
  writeFileSync(at("etc/hermes/start.env"), "API_SERVER_KEY=api-key\n");
  writeFileSync(at("opt/hermes/docker/entrypoint-dispatch.sh"), '#!/bin/sh\necho "$* $API_SERVER_KEY $(umask)"\n');
  chmodSync(at("opt/hermes/docker/entrypoint-dispatch.sh"), 0o755);
  writeFileSync(at("opt/data/logs/agent.log"), "INFO [local-a] conversation turn: msg='Where is the quillfeather'\n");
  writeFileSync(at("opt/data/logs/agent.log.1"), "INFO [local-a] conversation turn: msg='A quillfeather'\n");
  inEngine((db) => {
    db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE session_turn_leases (id TEXT);
      CREATE TABLE state_meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, content TEXT);
      CREATE TABLE sessions (id TEXT PRIMARY KEY);
      CREATE TABLE async_delegations (delegation_id TEXT PRIMARY KEY, parent_session_id TEXT, result_json TEXT);
      CREATE TABLE resumable_subagents (subagent_id TEXT PRIMARY KEY, record_json TEXT);
      INSERT INTO sessions VALUES ('local-a'), ('local-b');
      INSERT INTO async_delegations VALUES ('d1', 'local-a', 'Look for the quillfeather'), ('d2', 'local-b', 'Bake a cake'), ('d3', NULL, 'Nobody''s cake');
      INSERT INTO resumable_subagents VALUES ('s1', '{"goal":"Look for the quillfeather","owners":["local-a"]}'), ('s2', '{"goal":"Bake a cake","owners":["local-b"]}'), ('s3', '{"goal":"Nobody''s cake"}');
      CREATE VIRTUAL TABLE messages_fts USING fts5(content, content='messages', content_rowid='id');
      CREATE VIRTUAL TABLE messages_fts_trigram USING fts5(content, content='messages', content_rowid='id', tokenize='trigram');`);
    const add = db.prepare("INSERT INTO messages (session_id, content) VALUES (?, ?)");
    for (let i = 0; i < 60; i += 1) add.run(i % 2 ? "local-a" : "local-b", i % 2 ? `The quillfeather ${i} ${"lies in the drawer ".repeat(20)}` : `A cake ${i} for Sunday`);
    for (const table of ["messages_fts", "messages_fts_trigram"]) db.exec(`INSERT INTO ${table} (rowid, content) SELECT id, content FROM messages`);
    const meta = db.prepare("INSERT INTO state_meta (key, value) VALUES (?, ?)");
    for (const [one, said] of [["1", "The quillfeather is in the drawer."], ["2", "Here is the cake."]]) meta.run(`gateway.admission.result.v1.${one}`, JSON.stringify({ final_response: said }));
    db.exec("INSERT INTO session_turn_leases VALUES ('local-b')");
    add.run("local-b", '{"output": "flour, sugar", "full_output_path": "/opt/data/cache/terminal-output/out-2-7-bb.log"}');
  });
  for (const [name, text] of [
    ["cache/terminal-output/out-1-7-aa.log", "quillfeather"], ["cache/terminal-output/out-2-7-bb.log", "cake"], ["cache/delegation/live/deleg_1/task-0.log", "quillfeather"],
    ["logs/process-results/proc_1.json", "quillfeather"], ["cache/scratch/.last_prune", "cake"], ["cache/documents/native-inputs/recipe.pdf", "cake"],
  ]) {
    mkdirSync(path.dirname(at(`opt/data/${name}`)), { recursive: true });
    writeFileSync(at(`opt/data/${name}`), text);
  }
  // Its programs can put anything there, also a way out.
  symlinkSync(at("opt/data/cache/documents"), at("opt/data/cache/scratch/way-out"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** What the engine does when a conversation is deleted. */
const deleteIt = () => inEngine((db) => {
  for (const table of ["messages_fts", "messages_fts_trigram"]) db.exec(`INSERT INTO ${table} (${table}, rowid, content) SELECT 'delete', id, content FROM messages WHERE session_id = 'local-a'`);
  db.exec(`DELETE FROM messages WHERE session_id = 'local-a';
    DELETE FROM sessions WHERE id = 'local-a';
    INSERT INTO state_meta VALUES ('gateway.terminal_admission.v1.1', '{"admission_id":"1","target_session_id":"local-a"}'), ('gateway.terminal_identity.v1.5f', '"1"'),
      ('gateway.retired_session.v1.local-a', '{"retired_at":1}')`);
});

describe("what a deleted conversation leaves in the engine's files", () => {
  it("is gone after the next start, and everything else is still there", () => {
    deleteIt();
    expect(holds("quillfeather")).toEqual(expect.arrayContaining(["logs/agent.log", "logs/agent.log.1", "state.db"]));
    expect(start()).toBe("gateway run api-key 0002\n");
    expect(holds("quillfeather")).toEqual([]);
    // Another conversation still names the long output, or the engine looks after it itself.
    expect(holds("cake")).toEqual(expect.arrayContaining(["cache/terminal-output/out-2-7-bb.log", "cache/scratch/.last_prune", "cache/documents/native-inputs/recipe.pdf"]));
    expect(existsSync(at("opt/data/cache/scratch/way-out"))).toBe(false);
    inEngine((db) => {
      const found = (table: string) => db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${table} MATCH 'cake'`).get();
      expect(found("messages_fts")).toEqual({ n: 30 });
      expect(found("messages_fts_trigram")).toEqual({ n: 30 });
      expect(db.prepare("SELECT delegation_id AS id FROM async_delegations UNION SELECT subagent_id FROM resumable_subagents").all().map(({ id }) => id)).toEqual(["d2", "d3", "s2", "s3"]);
      // Without the last one the engine would take the deleted conversation for a new one.
      expect(db.prepare("SELECT key FROM state_meta ORDER BY key").all()).toEqual([{ key: "gateway.admission.result.v1.2" }, { key: "gateway.retired_session.v1.local-a" }]);
    });
  });

  it("costs nothing when nothing was deleted", () => {
    start();
    expect(holds("quillfeather")).toEqual(expect.arrayContaining(["logs/agent.log", "logs/agent.log.1", "cache/terminal-output/out-1-7-aa.log", "state.db"]));
    inEngine((db) => {
      expect(db.prepare("SELECT count(*) AS n FROM state_meta").get()).toEqual({ n: 2 });
      // Whoever was answering here died with the last start.
      expect(db.prepare("SELECT count(*) AS n FROM session_turn_leases").get()).toEqual({ n: 0 });
    });
  });

  it("never keeps the engine from starting", () => {
    rmSync(at("opt/data/state.db"));
    expect(start()).toBe("gateway run api-key 0002\n");
    expect(existsSync(at("opt/data/state.db"))).toBe(false);
    writeFileSync(at("opt/data/state.db"), "This is no database. ".repeat(100));
    expect(start("file is not a database")).toBe("gateway run api-key 0002\n");
  });
});
