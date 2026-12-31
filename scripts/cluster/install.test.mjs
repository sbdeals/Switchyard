import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { control, ensureRunning, macFiles, main, plan, runtimeFiles, startMac, watch, windowsFiles, windowsLauncher } from "./install.mjs";

test("Mac launch retries a transient label release and refuses a different owner", async () => {
  let count=0;
  const wait=[];
  const transient=Object.assign(new Error("Bootstrap failed"),{status:5});
  await startMac("gui/501","file",(verb)=>{
    if (verb==="print") throw Error("not loaded");
    if (++count < 3) throw transient;
  },ms=>wait.push(ms));
  assert.deepEqual(wait,[250,500]);
  await assert.rejects(startMac("gui/501","file",verb=>{
    if (verb==="print") return "path = different";
    throw transient;
  }), /Another launch agent/);
  await assert.rejects(startMac("gui/501","file",()=>{throw Error("permanent")}),/permanent/);
});

test("installer rejects SSH options, invalid resource limits and identity changes on restart", async () => {
  for (const args of [["install","--connect-to=-o"],["install","--connect-to","user@host"],
    ["install","--slots","0"],["install","--slots","17"],["install","--name"," "],["restart","--name","Other"]])
    await assert.rejects(main(args));
});

function fixture(t) {
  const parent = realpathSync(tmpdir());
  const dir = mkdtempSync(join(parent, "sy-link-test-"));
  t.after(() => {
    assert.equal(dirname(realpathSync(dir)), parent);
    assert.ok(basename(dir).startsWith("sy-link-test-"));
    rmSync(dir, { recursive: true, force: true });
  });
  const source = join(dir, "source");
  const root = join(dir, "My private cluster");
  const entry = join(source, "cluster", "agent.mjs");
  const installer = join(source, "cluster", "install.mjs");
  mkdirSync(join(source, "cluster", "assets"), { recursive: true });
  mkdirSync(root);
  copyFileSync(new URL("install.mjs", import.meta.url), installer);
  for (const name of ["peer-backup.mjs", "compute-peer.mjs", "cluster/agent.mjs", "cluster/jobs.test.mjs", "cluster/assets/page.html"]) {
    writeFileSync(join(source, name), name);
  }
  writeFileSync(join(source, "cluster", "assets", "font.woff2"), Buffer.from([0x77, 0, 0xff, 0x83, 0x80]));
  writeFileSync(join(source, "cluster", "assets", "OFL.txt"), "Font license\r\n");
  return { dir, root, source, entry, installer };
}

test("stage copies runtime dependencies, omits tests, and cannot register launchers", async (t) => {
  const { root, installer, source } = fixture(t);
  const output = execFileSync(process.execPath, [installer, "stage", "--root", root], { windowsHide: true, encoding: "utf8" });
  assert.deepEqual(JSON.parse(output), { action: "stage", root });
  await assert.rejects(ensureRunning(root), /installed companion/);
  const copied = join(root, "runtime", "scripts");
  for (const file of ["cluster/agent.mjs", "cluster/install.mjs", "cluster/assets/page.html", "compute-peer.mjs", "peer-backup.mjs"]) {
    assert.ok(existsSync(join(copied, file)), file);
  }
  assert.ok(!existsSync(join(copied, "cluster", "jobs.test.mjs")));
  assert.ok(!existsSync(join(root, "runtime", "launch.js")));
  for (const file of ["font.woff2", "OFL.txt"]) {
    assert.deepEqual(readFileSync(join(copied, "cluster", "assets", file)), readFileSync(join(source, "cluster", "assets", file)));
  }
});

test("staging refuses unrelated folders, relative paths and custom live installation paths", async (t) => {
  const { root } = fixture(t);
  writeFileSync(join(root, "private"), "personal");
  await assert.rejects(main(["stage", "--root", root]), /empty/);
  await assert.rejects(main(["stage", "--root", "relative"]), /absolute/);
  await assert.rejects(main(["install", "--root", root]), /Only stage/);
  assert.equal(readFileSync(join(root, "private"), "utf8"), "personal");
});

test("update and uninstall only manage files from the install record", (t) => {
  const { root, source, entry } = fixture(t);
  const secret = join(root, "pairing-state");
  const destination = join(root, "runtime", "scripts", "cluster", "agent.mjs");
  writeFileSync(secret, "preserve");
  plan(root, runtimeFiles(root, source))();
  writeFileSync(entry, "new code");
  plan(root, runtimeFiles(root, source))();
  assert.equal(readFileSync(destination, "utf8"), "new code");
  const other = join(root, "runtime", "unrelated");
  writeFileSync(other, "mine");
  plan(root, new Map(), { uninstall: true })();
  assert.ok(!existsSync(destination));
  assert.equal(readFileSync(secret, "utf8"), "preserve");
  assert.equal(readFileSync(other, "utf8"), "mine");
});

test("conflicting launcher names and modified runtime files are left intact", (t) => {
  const { root, source, dir } = fixture(t);
  const target = join(dir, "existing.lnk");
  writeFileSync(target, "someone else's");
  const files = runtimeFiles(root, source);
  assert.throws(() => plan(root, new Map([...files, [target, { data: "replace" }]])), /unmanaged/);
  assert.equal(readFileSync(target, "utf8"), "someone else's");
  plan(root, files)();
  const first = files.keys().next().value;
  writeFileSync(first, "modified");
  assert.throws(() => plan(root, files), /modified/);
  assert.throws(() => plan(root, new Map(), { uninstall: true }), /modified/);
});

test("macOS launch plans quote paths and separate login service from clickable app", (t) => {
  const { root, dir } = fixture(t);
  const launchers = macFiles(root + " & O'Brien", dir, "/opt/homebrew/bin/node");
  const [login, info, launch] = [...launchers.values()];
  assert.match(login.data, /<key>KeepAlive<\/key><true\/>/);
  assert.match(login.data, /&amp; O'Brien/);
  assert.match(login.data, /<string>serve<\/string><string>--root<\/string>/);
  assert.match(info.data, /LSUIElement/);
  assert.equal(launch.mode, 0o700);
  assert.ok(launch.data.includes("'open' '--root'"));
  assert.ok(launch.data.includes("O'\\''Brien"));
});

test("Windows launcher hides Node and refuses expandable paths", (t) => {
  const { root } = fixture(t);
  const text = windowsLauncher(root).toString("utf16le");
  assert.match(text, /agent\.mjs/);
  assert.match(text, /install\.mjs/);
  assert.match(text, /, 0, false\)/);
  assert.throws(() => windowsLauncher(root + "%PATH%"), /Unsupported/);
});

test("Windows builds shortcut bytes in the disposable folder without installing them", { skip: process.platform !== "win32" }, (t) => {
  const { root } = fixture(t);
  const files = windowsFiles(root, true);
  const links = [...files.entries()].filter(([name]) => name.endsWith(".lnk"));
  assert.equal(links.length, 3);
  for (const [, { data }] of links) assert.equal(data.readUInt32LE(), 76);
});

test("Windows hidden launcher opens only the disposable fixture", { skip: process.platform !== "win32" }, async (t) => {
  const { root, source, entry } = fixture(t);
  writeFileSync(entry, `
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    writeFileSync(join(process.argv[4], "opened"), JSON.stringify([process.env.SY_PRIVATE_FIXTURE ?? null, process.env.ProgramData, ...process.argv.slice(2)]));
  `);
  plan(root, runtimeFiles(root, source))();
  const js = join(root, "runtime", "launch.js");
  const opened = join(root, "opened");
  writeFileSync(js, windowsLauncher(root));
  execFileSync(join(process.env.SystemRoot, "System32", "wscript.exe"), ["//B", "//Nologo", js, "open"], {
    windowsHide: true, env: { ...process.env, SY_PRIVATE_FIXTURE: "do not forward" },
  });
  for (let i = 0; i < 40 && !existsSync(opened); i++) await delay(100);
  assert.deepEqual(JSON.parse(readFileSync(opened, "utf8")), [null, process.env.ProgramData, "open", "--root", root]);
});

test("watchdog restarts a crashed fixture, clears stale stop requests and targets only its child", { timeout: 15_000 }, async (t) => {
  const { root, source, entry, dir } = fixture(t);
  const endpoint = process.platform === "win32" ? "\\\\.\\pipe\\sy-test-" + randomUUID() : join(dir, "watch.sock");
  writeFileSync(entry, `
    import { appendFileSync, existsSync, unlinkSync, writeFileSync } from "node:fs";
    if (process.argv[2] !== "serve" || process.argv[4] !== process.cwd()) process.exit(2);
    if (!existsSync("runs")) { appendFileSync("runs", "1"); process.exit(1); }
    appendFileSync("runs", "2");
    setInterval(() => {
      if (existsSync("stop-request")) {
        unlinkSync("stop-request");
        writeFileSync("clean", "yes");
        process.exit(0);
      }
    }, 30);
  `);
  plan(root, runtimeFiles(root, source))();
  writeFileSync(join(root, "stop-request"), "stale");
  const server = await watch(root, endpoint);
  t.after(async () => { if (server.listening) await control(endpoint, "stop"); });
  assert.ok(!existsSync(join(root, "stop-request")));
  assert.equal(await control(endpoint, "status"), "running");
  const runs = join(root, "runs");
  for (let i = 0; i < 90; i++) {
    if (existsSync(runs) && readFileSync(runs, "utf8") === "12") break;
    await delay(100);
  }
  assert.equal(readFileSync(runs, "utf8"), "12");
  assert.equal(await control(endpoint, "stop"), "stopped");
  assert.equal(readFileSync(join(root, "clean"), "utf8"), "yes");
  assert.equal(await control(endpoint, "status"), null);
});
