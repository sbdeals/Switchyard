import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { approvedSources, cleanupSources, expandProject } from "./sources.mjs";

const hash = data => createHash("sha256").update(data).digest("hex");
function setup(t) {
  const parent = fs.realpathSync(tmpdir()), dir = fs.mkdtempSync(join(parent, "sy-sources-"));
  const root = join(dir, "host"), folder = join(dir, "project");
  fs.mkdirSync(root);
  fs.mkdirSync(folder);
  const db = new DatabaseSync(join(root, "workspace.db")), databases = [db];
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE notes(text); INSERT INTO notes VALUES ('saved');");
  t.after(() => {
    for (const opened of databases) opened.close();
    assert.equal(dirname(fs.realpathSync(dir)), parent);
    assert.match(basename(dir), /^sy-sources-/);
    fs.rmSync(dir, { recursive: true });
  });
  const spec = (path = folder, kind = "folder") => ({ id: "my-project", label: "Project", path, kind });
  return { root, folder, dir, db, databases, spec };
}

test("always captures the linked workspace and a consistent approved SQLite snapshot, even with WAL transactions", async t => {
  const { root, db, dir, spec, databases } = setup(t);
  const source = join(dir, "other.sqlite");
  const other = new DatabaseSync(source);
  other.exec("PRAGMA journal_mode=WAL; CREATE TABLE notes(text); INSERT INTO notes VALUES ('other');");
  databases.push(other);
  db.exec("BEGIN; INSERT INTO notes VALUES ('uncommitted');");
  const list = await approvedSources({ root, projects: [spec(source, "sqlite")] });
  assert.deepEqual(list.map(s => s.id), ["workspace", "my-project"]);
  for (const [i, entry] of list.entries()) {
    assert.equal(entry.kind, "file");
    assert.equal(entry.sha256, hash(fs.readFileSync(entry.path)));
    const restored = new DatabaseSync(entry.path, { readOnly: true });
    try {
      assert.equal(restored.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      assert.deepEqual(restored.prepare("SELECT text FROM notes").all().map(row => row.text), [i ? "other" : "saved"]);
    } finally { restored.close(); }
  }
  const copy = await approvedSources({ root });
  assert.equal(copy[0].sha256, list[0].sha256);
  cleanupSources(copy);
  const stage = dirname(list[0].path);
  list[0].path = source;
  cleanupSources(list);
  cleanupSources(list);
  assert.equal(fs.existsSync(stage), false);
  assert(fs.existsSync(source));
});

test("stable, portable folder archive, detached individual files and fresh recovery", async t => {
  const { root, folder, dir, spec } = setup(t);
  const deep = join(folder, "sub", "A".repeat(74), "B".repeat(48));
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(join(deep, "hello.txt"), "hello");
  fs.writeFileSync(join(folder, "empty"), "");
  fs.writeFileSync(join(folder, "café.txt"), "a".repeat(1048577));
  for (const ignored of [".git", "node_modules", "dist", ".ssh", "build", ".next"]) {
    fs.mkdirSync(join(folder, ignored));
    fs.writeFileSync(join(folder, ignored, "test"), "not-exported");
  }
  for (const name of [".env", ".env.production", "server.pem", "credentials.json", ".npmrc", "test.key", ".mcp.json", ".mcp.local.json"]) {
    fs.writeFileSync(join(folder, name), "not-exported");
  }
  const one = join(dir, "readme.md");
  fs.writeFileSync(one, "plain");
  const config = { root, projects: [spec(), { ...spec(one, "file"), id: "readme" }] };
  const list = await approvedSources(config);
  const second = await approvedSources(config);
  assert.deepEqual(list.map(s => s.sha256), second.map(s => s.sha256));
  fs.writeFileSync(one, "changed");
  assert.equal(fs.readFileSync(list[2].path, "utf8"), "plain");
  const tar = list[1].path, to = join(dir, "restored");
  assert(!fs.readFileSync(tar).includes("not-exported"));
  assert.match(execFileSync("tar", ["-tf", tar], { encoding: "utf8" }), /switchyard-project\.json/);
  assert.deepEqual(expandProject(tar, to), { files: 3, bytes: 1048582 });
  assert.equal(fs.readFileSync(join(to, "sub", "A".repeat(74), "B".repeat(48), "hello.txt"), "utf8"), "hello");
  assert.deepEqual(fs.readFileSync(join(to, "café.txt")), fs.readFileSync(join(folder, "café.txt")));
  assert.throws(() => expandProject(tar, to));
  cleanupSources(list);
  cleanupSources(second);
});

test("rejects links, hardlinks, private sources, traversal, corrupt databases and duplicate IDs without stale staging", async t => {
  const { root, folder, dir, spec } = setup(t);
  const source = join(dir, "outside.txt");
  fs.writeFileSync(source, "private");
  const alias = join(dir, "alias");
  fs.symlinkSync(folder, alias, "junction");
  fs.linkSync(source, join(folder, "hard"));
  const privateFile = join(dir, ".env");
  fs.writeFileSync(privateFile, "private");
  for (const projects of [[spec()], [spec(alias)], [spec(privateFile, "file")], [spec(dir)], [spec("relative")],
    [spec(folder + "/../outside.txt", "file")], [spec(join(root, "workspace.db"), "sqlite")]]) {
    await assert.rejects(approvedSources({ root, projects }));
  }
  fs.unlinkSync(join(folder, "hard"));
  await assert.rejects(approvedSources({ root, projects: [spec(source, "sqlite")] }));
  await assert.rejects(approvedSources({ root, projects: [spec(source, "file"), spec(source, "file")] }));
  fs.symlinkSync(root, join(folder, "linked"), "junction");
  await assert.rejects(approvedSources({ root, projects: [spec()] }));
  assert(!fs.readdirSync(root).some(name => name.startsWith("sources-")));
});

test("automatic capture keeps working sources after a missing project, a blocked link and a failed partial export", async t => {
  const { root, dir, folder, spec } = setup(t);
  fs.writeFileSync(join(folder, "notes.md"), "recovered");
  const missing = join(dir, "missing"), blocked = join(dir, "blocked"), invalid = join(dir, "invalid");
  fs.symlinkSync(folder, blocked, "junction");
  fs.mkdirSync(invalid);
  fs.writeFileSync(join(invalid, "a.txt"), "before failure");
  fs.writeFileSync(join(invalid, "data.sqlite"), "unsupported");
  const projects = [missing, blocked, invalid, folder].map((path, i) => ({ ...spec(path), label: "Project " + i, id: "p" + i }));
  await assert.rejects(approvedSources({ root, projects }));
  const list = await approvedSources({ root, projects, tolerant: true });
  assert.deepEqual(list.map(source => source.id), ["workspace", "p3"]);
  assert.deepEqual(list.sourceErrors, [0, 1, 2].map(i => "Project " + i + " could not be backed up."));
  assert.deepEqual(fs.readdirSync(dirname(list[0].path)).sort(), ["p3.project.tar", "workspace.sqlite"]);
  assert.deepEqual(expandProject(list[1].path, join(dir, "fresh")), { files: 1, bytes: 9 });
  cleanupSources(list);
  fs.mkdirSync(missing);
  fs.writeFileSync(join(missing, "notes.txt"), "back");
  const recovered = await approvedSources({ root, projects: [projects[0]], tolerant: true });
  assert.deepEqual(recovered.map(source => source.id), ["workspace", "p0"]);
  assert.deepEqual(recovered.sourceErrors, []);
  cleanupSources(recovered);
});

function fixtureGit(folder, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1" });
  return execFileSync("git", ["-C", folder, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
    "-c", "core.autocrlf=false", ...args], { encoding: "utf8", windowsHide: true, env });
}

test("repository keeps edits and tracked tests while counting ignored files, credentials and generated outputs", async t => {
  const { root, folder, dir, spec } = setup(t);
  const put = (name, data) => {
    const file = join(folder, name);
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  };
  fixtureGit(folder, "init", "--quiet", "--template=");
  put(".gitignore", "ignored.txt\n");
  put("app/main.ts", "staged");
  put("app/secret-policy.test.ts", "test");
  put("desktop/build/entitlements.mac.plist", "input");
  const blockedFiles = ["ignored.txt", ".env", "credentials.json", "keys/private.pem", "desktop/build/output.bin",
    ".mcp.json", "nested/.mcp.local.json", "nested/.MCP.override.yml", "nested/.mcp.ts", ".claude/launch.json", ".vscode/settings.json", "mcp_config.json"];
  for (const file of blockedFiles) put(file, "excluded-data");
  fixtureGit(folder, "add", "-f", "--", ".");
  put("app/main.ts", "working edit");
  put("untracked.txt", "excluded-data");
  fs.symlinkSync(root, join(folder, "untracked-link"), "junction");
  const projects = [spec(folder, "repository")];
  const list = await approvedSources({ root, projects });
  assert.equal(list.excluded, blockedFiles.length);
  await assert.rejects(approvedSources({ root, projects: [spec(join(folder, ".mcp.json"), "file")] }));
  const tar = list[1].path, to = join(dir, "recovered");
  assert(!fs.readFileSync(tar).includes("excluded-data"));
  assert.equal(expandProject(tar, to).files, 4);
  assert.equal(fs.readFileSync(join(to, "app", "main.ts"), "utf8"), "working edit");
  assert.equal(fs.readFileSync(join(to, "app", "secret-policy.test.ts"), "utf8"), "test");
  assert.equal(fs.readFileSync(join(to, "desktop", "build", "entitlements.mac.plist"), "utf8"), "input");
  assert(!fs.existsSync(join(to, ".git")));
  cleanupSources(list);
  // A tracked path disappearing or changing type must not silently reduce coverage.
  const file = join(folder, "app", "main.ts");
  fs.unlinkSync(file);
  await assert.rejects(approvedSources({ root, projects }));
  fs.symlinkSync(root, file, "junction");
  const blocked = await approvedSources({ root, projects, tolerant: true });
  assert.deepEqual(blocked.map(source => source.id), ["workspace"]);
  assert.deepEqual(blocked.sourceErrors, ["Project could not be backed up."]);
  cleanupSources(blocked);
});

// Run from the root of a real Switchyard checkout on either host, with
// SWITCHYARD_TEST_CHECKOUT=1. No peer, remote helper, push or network access.
if (process.env.SWITCHYARD_TEST_CHECKOUT === "1") test("local Switchyard checkout round trip", async t => {
  const { root, dir } = setup(t);
  const path = process.cwd(), to = join(dir, "restored");
  const projects = [{ path, id: "switchyard", kind: "repository", label: "Switchyard project files" }];
  const start = performance.now();
  const list = await approvedSources({ root, projects });
  try {
    const captured = performance.now();
    const result = expandProject(list[1].path, to);
    const restored = performance.now();
    const names = fixtureGit(path, "ls-files", "--cached", "-z", "--").split("\0").filter(Boolean);
    assert.equal(result.files + list.excluded, names.length);
    const absent = names.filter(name => !fs.existsSync(join(to, name)));
    assert.deepEqual(absent, names.filter(name => [".claude/launch.json", ".mcp.json", "dashboard/.env.example"].includes(name)));
    for (const name of names) {
      if (!absent.includes(name)) assert(fs.readFileSync(join(to, name)).equals(fs.readFileSync(join(path, name))), "Restored bytes changed.");
    }
    t.diagnostic(JSON.stringify({ ...result, excluded: list.excluded, exportMs: Math.round(captured - start), restoreMs: Math.round(restored - captured) }));
  } finally { cleanupSources(list); }
});

test("tampered payload, traversal, link records, truncation, extra data and destination links cannot restore", async t => {
  const { root, folder, dir, spec } = setup(t);
  fs.writeFileSync(join(folder, "hello.txt"), "content");
  const list = await approvedSources({ root, projects: [spec()] });
  const file = list[1].path, data = fs.readFileSync(file), to = join(dir, "new");
  const link = join(dir, "link");
  fs.symlinkSync(folder, link, "junction");
  assert.throws(() => expandProject(file, join(link, "new")));
  for (const i of [512, 156, 0, 1540, data.length - 1]) {
    const changed = Buffer.from(data);
    if (i === 0) changed.write("../escape"); else changed[i] ^= 2;
    fs.writeFileSync(file, changed);
    assert.throws(() => expandProject(file, to));
  }
  for (const changed of [data.subarray(0, -1), Buffer.concat([data, Buffer.alloc(512)])]) {
    fs.writeFileSync(file, changed);
    assert.throws(() => expandProject(file, to));
  }
  assert(!fs.existsSync(to));
  assert(!fs.existsSync(join(dir, "escape")));
  cleanupSources(list);
});

test("opt-in dashboard export uses only the latest tested full copy, reports corruption and never starts real Docker", async t => {
  const { root, dir } = setup(t);
  const from = join(dir, "backups");
  fs.mkdirSync(from);
  const names = ["2026-12-01T13-20-01Z", "2026-12-02T13-20-01Z", "2026-12-03T13-20-01Z"];
  for (const date of names) {
    const folder = join(from, date);
    fs.mkdirSync(join(folder, "volumes"), { recursive: true });
    const parts = "volume\tshop\tdata\t4\t\n";
    fs.writeFileSync(join(folder, "about.tsv"), "finished\t12\nmissing\t0\n");
    fs.writeFileSync(join(folder, "parts.tsv"), parts);
    fs.writeFileSync(join(folder, "tested.tsv"), (date === names[2] ? "failed" : "ok") + "\t14\t1\t2\t3\t\t\n");
    fs.writeFileSync(join(folder, "volumes", "data.tar"), "safe");
    fs.writeFileSync(join(folder, "unrelated"), "do not export");
    fs.writeFileSync(join(folder, "SHA256SUMS"), hash(parts) + "  parts.tsv\n" + hash("safe") + "  volumes/data.tar\n");
  }
  let count = 0;
  const fake = (cmd, args) => {
    count++;
    assert.equal(cmd, "docker");
    if (args[0] === "container") return "sha256:" + "a".repeat(64);
    if (args[0] === "volume") return "local null";
    assert(args.includes("--network=none") && args.includes("--pull=never"));
    assert(args.some(a => a.includes("switchyard-backups,target=/backups,readonly")));
    const out = args.find(a => a.startsWith("type=bind")).slice("type=bind,source=".length, -",target=/out".length);
    const code = args.at(-1).replace("'/backups','/out'", JSON.stringify(from) + "," + JSON.stringify(out));
    return execFileSync(process.execPath, ["-e", code], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  };
  cleanupSources(await approvedSources({ root }, fake));
  assert.equal(count, 0);
  const list = await approvedSources({ root, includeDashboard: true }, fake);
  assert.equal(list[1]?.kind, "snapshot");
  assert.equal(basename(list[1].path), names[1]);
  assert(!fs.existsSync(join(list[1].path, "unrelated")));
  cleanupSources(list);
  fs.writeFileSync(join(from, names[1], "volumes", "data.tar"), "bad");
  const failed = await approvedSources({ root, includeDashboard: true }, fake);
  assert.deepEqual(failed.map(entry => entry.id), ["workspace"]);
  assert.match(failed.warnings[0], /failed verification/);
  cleanupSources(failed);
});
