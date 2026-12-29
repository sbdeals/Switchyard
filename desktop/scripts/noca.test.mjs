import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { win32 as path } from "node:path";
import { test } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("../src/main/noca.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} });
const dashboard = "http://127.0.0.1:3001";
const revision = "4a37b810-c861-40d7-b713-816a4712a950";
const local = "C:\\Fixture Account\\AppData\\Local";
const receipt = path.join(local, "Switchyard", "NOCA", "pairing.json");

function fixture() {
  const children = [];
  const env = { LOCALAPPDATA: local, SystemRoot: "C:\\Windows", PRIVATE_KEY: "never pass this" };
  const f = {
    children, marker: { revision }, active: true, regular: true, requests: [],
    response: () => Response.json([{ controller: "computer", revision }]),
    start(url = dashboard) { return api.watchComputerController(session, url, () => f.active, "fixture"); },
  };
  const session = {
    fetch: async (url, options) => {
      f.requests.push({ url, credentials: options.credentials, redirect: options.redirect });
      return f.response();
    },
  };
  const mocks = {
    "node:path": path,
    "node:fs/promises": {
      async lstat(file) {
        assert.equal(file, receipt);
        return { isFile: () => f.regular, nlink: 1, size: 72 };
      },
      async readFile(file) {
        assert.equal(file, receipt);
        if (!f.marker) throw new Error("No receipt");
        return JSON.stringify(f.marker);
      },
    },
    "node:child_process": {
      spawn: (exe, args, options) => {
        const stdin = Object.assign(new EventEmitter(), { end() { this.closed = true; } });
        const child = Object.assign(new EventEmitter(), {
          exe, args, options, stdin, stdout: new EventEmitter(), exitCode: null, signalCode: null,
        });
        children.push(child);
        return child;
      },
    },
    "./logging.js": { log() {} },
    "./computer-session.js": { watchComputerSession: (_, __, ___, receipt, _active, hold) => {
      f.hold = hold;
      f.receipt = receipt;
      return { changed: (revision) => {
        f.paired = revision;
        if (!revision) f.onLost?.();
      }, stop() {} };
    } },
  };
  const api = {};
  runInNewContext(outputText, {
    exports: api, require: (id) => mocks[id], AbortSignal, process: { env },
    setInterval: (callback) => { f.tick = callback; }, clearInterval: () => { f.tick = undefined; },
  });
  return f;
}

test("no launch without local opt-in and a fresh matching signed-in desktop revision", async () => {
  const f = fixture();
  for (const url of ["http://localhost:3001", "http://127.0.0.1:3001@elsewhere", "https://example.org"]) {
    assert.equal(f.start(url), undefined);
  }
  f.marker = null;
  const watch = f.start();
  await setImmediate();
  f.marker = { revision: "not-a-uuid" };
  await watch.check();
  f.marker = { revision };
  f.regular = false;
  await watch.check();
  assert.equal(f.requests.length, 0);
  f.regular = true;
  for (const response of [
    () => Response.json([{ controller: "browser", revision }]),
    () => Response.json([{ controller: "computer", revision: "stale" }]),
    () => Response.json([{ controller: "computer", revision }], { status: 403 }),
    () => Response.json([]), () => new Response("login"), () => { throw Error("offline"); },
  ]) {
    f.response = response;
    await watch.check();
  }
  assert.equal(f.children.length, 0);
  watch.stop();
});

test("one fixed supervisor uses only file paths and loopback, stops on disconnect, never kills a port owner", async () => {
  const f = fixture();
  const watch = f.start();
  await setImmediate();
  await f.tick();
  assert.equal(f.children.length, 1);
  assert.deepEqual(f.requests[0], { url: dashboard + "/api/agent/computer-use", credentials: "include", redirect: "error" });
  const { exe, args, options, stdin } = f.children[0];
  assert.deepEqual(Array.from(options.stdio), ["pipe", "pipe", "ignore"]);
  assert.equal(exe, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.equal(options.windowsHide, true);
  assert.equal(options.env.PATHEXT, ".EXE");
  assert.equal(options.env.PRIVATE_KEY, undefined);
  assert.equal(options.env.COMPUTER_INTERACTION_HOST, "127.0.0.1");
  assert.equal(options.env.COMPUTER_INTERACTION_PORT, "18963");
  assert.equal(options.env.NOCA_SERVICE_AUTH_TOKEN_FILE, path.join(local, "Switchyard", "NOCA", "controller.auth"));
  const script = args.at(-1);
  assert.ok(!script.includes(revision) && !script.includes(local));
  assert.match(script, /IsInRole.*Administrator/);
  assert.match(script, /GetOwner.*User\.Value/);
  assert.match(script, /363e6d1cc23cec7918e796fa38cc09407f7a282eb54327c1a6c5f8a3e6275597/);
  assert.match(script, /if \(listening\) \{exit 0\}[\s\S]*\[SwitchyardJob\]::OwnSupervisor\(\)[\s\S]*\[Diagnostics.Process\]::Start\(\$start\)/);
  assert.match(script, /CreateJobObjectW\(IntPtr.Zero, IntPtr.Zero\)/);
  assert.match(script, /AssignProcessToJobObject\(job, GetCurrentProcess\(\)\)/);
  assert.match(script, /\$start.UseShellExecute = \$false/);
  assert.doesNotMatch(script, /taskkill|Stop-Process/);
  assert.match(script, /LocalAddress -ne '127.0.0.1'/);
  assert.match(script, /ParentProcessId -ne \$p.Id/);
  assert.match(script, /ParentProcessId -ne \$p.Id[\s\S]*OpenStandardOutput\(\).WriteByte\(1\)/);
  f.response = () => Response.json([]);
  await watch.check();
  assert.equal(stdin.closed, true);
  watch.stop();
  assert.equal(f.tick, undefined);
});

test("only a verified, owned listener can enable task approval", async () => {
  const f = fixture();
  const watch = f.start();
  await setImmediate();
  await watch.check();
  assert.equal(f.paired, undefined);
  // Existing port owner. The supervisor returns success without a ready byte.
  const orphan = f.children[0];
  orphan.emit("exit", 0);
  orphan.emit("close", 0);
  await setImmediate();
  assert.equal(f.children.length, 1);
  assert.equal(f.paired, undefined);
  await f.tick();
  const child = f.children[1];
  orphan.stdout.emit("data", Buffer.from([1]));
  await setImmediate();
  assert.equal(f.paired, undefined);
  child.stdout.emit("data", Buffer.from([1]));
  await setImmediate();
  assert.equal(f.paired, revision);
  child.emit("exit", 1);
  assert.equal(f.paired, undefined);
  watch.stop();
});

test("failed startup, unexpected output or revocation during launch cannot sign a heartbeat", async () => {
  for (const reason of ["spawn", "wrong", "large", "terminated", "revoked", "disconnected"]) {
    const f = fixture();
    const watch = f.start();
    await setImmediate();
    const child = f.children[0];
    if (reason === "spawn") child.emit("error", new Error("start failed"));
    if (reason === "wrong") child.stdout.emit("data", Buffer.from([0]));
    if (reason === "large") child.stdout.emit("data", Buffer.alloc(65536, 1));
    if (reason === "terminated") child.exitCode = 0;
    if (reason === "revoked") f.marker = null;
    if (reason === "disconnected") f.response = () => Response.json([]);
    child.stdout.emit("data", Buffer.from([1]));
    await setImmediate();
    assert.equal(f.paired, undefined, reason);
    assert.equal(child.stdin.closed, true, reason);
    watch.stop();
  }
});

test("lost supervision immediately revokes task readiness and stale polls cannot restore it", async () => {
  for (const reason of ["end", "close", "error", "stdin", "duplicate", "exit"]) {
    const f = fixture();
    const watch = f.start();
    await setImmediate();
    const child = f.children[0];
    child.stdout.emit("data", Buffer.from([1]));
    await setImmediate();
    assert.equal(f.paired, revision, reason);
    const stale = watch.check();
    if (reason === "exit") child.emit("exit", 1);
    else if (reason === "stdin") child.stdin.emit("close");
    else if (reason === "duplicate") child.stdout.emit("data", Buffer.from([1]));
    else child.stdout.emit(reason);
    assert.equal(f.paired, undefined, reason);
    await stale;
    assert.equal(f.paired, undefined, reason);
    assert.equal(child.stdin.closed, true, reason);
    watch.stop();
  }
});

test("a superseded response cannot start a controller after revocation or quit", async () => {
  const f = fixture();
  let respond;
  f.response = () => new Promise((resolve) => { respond = resolve; });
  const watch = f.start();
  await setImmediate();
  f.response = () => Response.json([]);
  await watch.check();
  respond(Response.json([{ controller: "computer", revision }]));
  await setImmediate();
  assert.equal(f.children.length, 0);
  f.response = () => Response.json([{ controller: "computer", revision }]);
  await f.tick();
  assert.equal(f.children.length, 1);
  f.active = false;
  await f.tick();
  assert.equal(f.children[0].stdin.closed, true);
  f.active = true;
  const checking = watch.check();
  watch.stop();
  await checking;
  assert.equal(f.children.length, 1);
});

test("the emergency stop closes the owned process and blocks restarts until confirmed", async () => {
  const f = fixture();
  const watch = f.start();
  await setImmediate();
  f.children[0].stdout.emit("data", Buffer.from([1]));
  await setImmediate();
  assert.equal(f.paired, revision);
  assert.equal(await f.receipt(), revision);
  // Revocation can synchronously ask the supervisor to hold again.
  let notifications = 0;
  f.onLost = () => { notifications++; f.hold(true); };
  const stale = watch.check();
  f.hold(true);
  assert.equal(f.paired, undefined);
  assert.equal(notifications, 1);
  assert.equal(f.children[0].stdin.closed, true);
  await stale;
  await f.tick();
  assert.equal(f.children.length, 1);
  f.hold(false);
  await setImmediate();
  assert.equal(f.children.length, 1);
  f.children[0].emit("close", 0);
  await setImmediate();
  assert.equal(f.children.length, 2);
  await watch.check();
  assert.equal(f.children.length, 2);
  assert.equal(f.paired, undefined);
  f.children[1].stdout.emit("data", Buffer.from([1]));
  await setImmediate();
  assert.equal(f.paired, revision);
  watch.stop();
});

// Exercise the packaged supervisor's exact job setup and direct launch on
// Windows PowerShell 5.1. Only self-expiring sleep processes are involved.
for (const abrupt of [false, true]) {
  test(`Windows supervisor ${abrupt ? "forced exit" : "EOF"} removes its tree and leaves an unrelated process alone`, {
    skip: process.platform !== "win32", timeout: 60_000,
  }, async (t) => {
    const f = fixture();
    const watch = f.start();
    await setImmediate();
    watch.stop();
    const { args, options } = f.children[0];
    const script = args.at(-1);
    const ready = script.split("\n").find((line) => line.includes("OpenStandardOutput"))?.trim();
    assert.equal(ready, "[Console]::OpenStandardOutput().WriteByte(1)");
    const launch = script.slice(script.indexOf("  Add-Type"), script.indexOf("  for ($i=0;")).replace(
      "$p = [Diagnostics.Process]::Start($start)", "$start.Arguments = 'launcher.cjs'\n  $p = [Diagnostics.Process]::Start($start)",
    );
    const root = process.env.SystemRoot;
    const system = path.join(root, "System32");
    const shell = path.join(system, "WindowsPowerShell", "v1.0");
    const scratch = mkdtempSync(path.join(tmpdir(), "switchyard-job-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
    // The leaf reports its own identity. No desktop, interactive PowerShell
    // session, process-name search or CIM service is required in the runner.
    writeFileSync(path.join(scratch, "launcher.cjs"), `
const fs = require("node:fs");
if (process.argv[2] === "leaf") {
  fs.writeFileSync("started.tmp", process.ppid + " " + process.pid);
  fs.renameSync("started.tmp", "ready");
} else {
  console.log("discard stdout");
  console.error("discard stderr");
  require("node:child_process").spawn(process.execPath, [__filename, "leaf"], { windowsHide: true, stdio: "ignore" });
}
setTimeout(() => {}, 90000);
`);
    const command = `
$ErrorActionPreference = 'Stop'
$inputClosed = [Console]::OpenStandardInput().ReadAsync([byte[]]::new(1),0,1)
$exe = $env:TEST_NODE
$dir = $env:TEST_DIR
[Console]::Error.WriteLine('starting job')
${launch}
[Console]::Error.WriteLine('waiting for leaf')
$report = [IO.Path]::Combine($dir, 'ready')
while (![IO.File]::Exists($report)) {
  if ($p.WaitForExit(100)) {throw ('The test launcher exited early: ' + $p.ExitCode)}
}
$ids = [IO.File]::ReadAllText($report).Split(' ')
if ([int]$ids[0] -ne $p.Id -or [int]$ids[1] -eq $p.Id) {throw 'Unexpected test tree.'}
${ready}
while (!$inputClosed.IsCompleted -and !$p.WaitForExit(100)) {}
if (!$inputClosed.IsCompleted -or $p.HasExited) {throw 'No live ready acknowledgement.'}
`;
    const sentinel = spawn(process.execPath, ["-e", "setTimeout(() => {}, 90000)"], { windowsHide: true });
    t.after(() => sentinel.kill());
    await once(sentinel, "spawn");
    const child = spawn(path.join(shell, "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", command], {
      cwd: system, windowsHide: true, env: {
        SystemRoot: root, WINDIR: root, PATH: [system, root, shell].join(";"),
        PATHEXT: options.env.PATHEXT, PSModulePath: path.join(shell, "Modules"),
        TEMP: process.env.TEMP, TMP: process.env.TMP, USERPROFILE: process.env.USERPROFILE,
        TEST_NODE: process.execPath, TEST_DIR: scratch,
      },
    });
    t.after(() => child.kill());
    const done = once(child, "close");
    let errors = "";
    child.stderr.on("data", (data) => { errors += data; });
    const timeout = setTimeout(() => child.kill(), 45_000);
    t.after(() => clearTimeout(timeout));
    let tree;
    for await (const data of child.stdout) {
      assert.equal(tree, undefined, "Only one readiness signal is allowed");
      assert.deepEqual([...data], [1]);
      const report = readFileSync(path.join(scratch, "ready"), "utf8");
      assert.match(report, /^[1-9]\d* [1-9]\d*$/);
      tree = report.split(" ").map(Number);
      for (const pid of tree) assert.ok(process.kill(pid, 0));
      if (abrupt) assert.ok(child.kill("SIGKILL"));
      else child.stdin.end();
    }
    const [code, signal] = await done;
    assert.ok(tree, "Supervisor did not report ready. " + errors);
    if (abrupt) assert.equal(signal, "SIGKILL");
    else assert.equal(code, 0, errors);
    for (const pid of tree) {
      // Windows can still be reaping the descendants when the supervisor exits.
      const gone = () => {
        try { process.kill(pid, 0); return false; }
        catch (error) { if (error.code === "ESRCH") return true; throw error; }
      };
      for (let i = 0; i < 60 && !gone(); i++) await delay(50);
      assert.ok(gone(), "An owned sleep survived");
    }
    assert.ok(process.kill(sentinel.pid, 0));
  });
}
