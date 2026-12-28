import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";

import { WorkerLeases } from "../dist/lib.js";

const fingerprint = "AAAA-BBBB-CCCC-DDDD";
const task = { kind: "app", image: "studio/web:1", port: 8080, portable: true };
const directTask = { kind: "app", image: task.image, port: task.port };
const encode = value => Buffer.from(value).toString("base64");
const archive = tar => encode(gzipSync(tar));

function entry(name, type, data = "") {
  const header = Buffer.alloc(512);
  header.write(name);
  header.write(type === "5" ? "0000700" : "0000600", 100);
  header.write("0177774", 108);
  header.write("0177774", 116);
  header.write(Buffer.byteLength(data).toString(8).padStart(11, "0"), 124);
  header.write("00000000000", 136);
  header.fill(" ", 148, 156);
  header.write(type, 156);
  header.write("ustar  ", 257);
  header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0", 148);
  return Buffer.concat([header, Buffer.from(data)], 512 + 512 * Math.ceil(Buffer.byteLength(data) / 512));
}

const tar = (...files) => Buffer.concat([entry("./", "5"), ...files, Buffer.alloc(1024)]);
const original = tar(entry("./db.sqlite", "0", "initial"));
const updated = tar(entry("./db.sqlite", "0", "initial"), entry("./db.sqlite-wal", "0", Buffer.from([0, 255, 17])));

async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail("The worker did not reach the expected state");
}

// Emulate the Docker CLI's stdio boundary. Exercise real HTTP framing, archive
// parsing, compression, lease expiry and controller acknowledgements on all OSes.
function fixture(t, send, options = {}) {
  const calls = [];
  const requests = [];
  const messages = [];
  const lease = { task: options.task ?? task, jobId: randomUUID(), leaseId: randomUUID(), ttlMs: 15_000, expiresAt: Date.now() + 15_000 };
  let state = original;
  let watchdog;
  const engine = {
    allowed: new Set([task.image]),
    imageId: async () => "sha256:" + "a".repeat(64),
    execute: async args => { calls.push(args); return ""; },
    launch(args) {
      calls.push(args);
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
      });
      if (args[0] === "run") {
        watchdog = child;
        queueMicrotask(() => child.stdout.write("ready\n"));
      } else if (args.includes("nc")) {
        let input = Buffer.alloc(0);
        child.stdin.on("data", chunk => {
          input = Buffer.concat([input, chunk]);
          const end = input.indexOf("\r\n\r\n");
          if (end < 0) return;
          const headers = input.subarray(0, end).toString("latin1");
          const body = input.subarray(end + 4);
          if (body.length < Number(/Content-Length: (\d+)/i.exec(headers)?.[1] ?? 0)) return;
          requests.push({ headers, body });
          const write = headers.startsWith("POST ");
          if (write) state = updated;
          const status = headers.includes(" /redirect ") ? "307 Redirect" : write ? "201 Created" : "200 OK";
          const response = Buffer.concat([Buffer.from("HTTP/1.1 " + status + "\r\nContent-Type: text/plain\r\n" +
            "Set-Cookie: token=canary\r\nLocation: https://canary.invalid\r\nContent-Length: 3\r\nConnection: close\r\n\r\n"),
            Buffer.from([0, 255, 97])]);
          setImmediate(() => child.stdout.end(response));
        });
      } else {
        child.stdin.on("data", bytes => { state = options.corrupt ? original : bytes; });
        child.stdin.on("end", () => {
          if (args.includes("-cf")) child.stdout.end(state);
          else child.stdout.end();
          if (options.warning) child.stderr.end("canary");
          setImmediate(() => child.emit("close", 0));
        });
      }
      return child;
    },
    ...options.engine,
  };
  const worker = new WorkerLeases({ slots: 1, fingerprint, engine, relay: (data, signal) => {
    messages.push(data);
    return send(data, signal);
  }, ...options.worker });
  t.after(() => worker.close());
  const accept = (item = lease) => worker.accept({ fingerprint, status: "online", leases: [item], pollAfterMs: 1000 },
    Date.now(), new Map());
  accept();
  return { worker, accept, lease, calls, requests, messages,
    setData: bytes => { state = bytes; }, loseWatchdog: () => watchdog.emit("close", 1) };
}

test("a direct preview needs explicit local permission and can never use a portable worker", async t => {
  for (const worker of [{}, { relay: undefined }, { directApps: true }]) {
    const f = fixture(t, () => ({}), { task: directTask, worker });
    await until(() => f.worker.reports().length);
    assert.deepEqual(f.worker.reports(), [{ jobId: f.lease.jobId, leaseId: f.lease.leaseId, status: "failed" }]);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.messages, []);
    await f.worker.close();
  }
  const direct = fixture(t, () => ({}), { task: directTask, worker: { directApps: true, relay: undefined } });
  await until(() => direct.worker.reports().length);
  const [report] = direct.worker.reports();
  assert.equal(report.status, "ready");
  assert.equal(report.lan, false);
  assert.ok(report.port > 0);
  assert.ok(direct.calls.every(args => !args.includes("--mount") && !args.includes("--volumes-from")));
  await direct.worker.close();
});

test("losing the watchdog while paused aborts the commit and tears down the app and volume without thawing", async t => {
  const f = fixture(t, (data, signal) => {
    if (data.action === "restore") return { revision: 0 };
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  await until(() => f.messages.at(-1)?.action === "commit");
  const [watchdog, app] = f.calls.filter(args => args[0] === "run");
  const relayName = watchdog[watchdog.indexOf("--name") + 1];
  const appName = app[app.indexOf("--name") + 1];
  assert.ok(watchdog.includes("--rm") && app.includes("--rm"));
  assert.equal(app[app.indexOf("--pid") + 1], "container:" + relayName);
  assert.deepEqual(f.calls.find(args => args[0] === "pause"), ["pause", appName]);
  f.loseWatchdog();
  await until(() => f.worker.reports().length);
  assert.equal(f.worker.reports()[0].status, "failed");
  assert.ok(f.calls.every(args => args[0] !== "unpause"));
  assert.deepEqual(f.calls.at(-1), ["rm", "-f", "-v", appName, relayName]);
});

test("portable apps commit each reply with its frozen files and never publish a port", async t => {
  const requests = [
    { id: randomUUID(), method: "POST", path: "/write?q=1", headers: { "content-type": "application/octet-stream" },
      body: encode([0, 10, 255]) },
    { id: randomUUID(), method: "GET", path: "/redirect", headers: {}, body: "" },
  ];
  let sequence = 0;
  let acknowledge;
  const f = fixture(t, async data => {
    if (data.action === "restore") return { revision: 0 };
    if (data.action === "next") return sequence < requests.length ? { request: requests[sequence++] } : { drain: true };
    if (data.requestId === requests[0].id) await new Promise(resolve => { acknowledge = resolve; });
    return { revision: data.revision + 1 };
  });
  await until(() => acknowledge);
  f.accept();
  assert.deepEqual(f.worker.reports(), []);
  assert.equal(f.calls.at(-1).includes("-cf"), true);
  assert.equal(f.messages.at(-1).requestId, requests[0].id);
  assert.equal(f.calls.filter(args => args[0] === "unpause").length, 1);
  acknowledge();
  await until(() => f.messages.at(-1)?.drain);
  await f.worker.drain();
  assert.deepEqual(f.worker.reports(), []);
  assert.ok(f.messages.every(m => m.jobId === f.lease.jobId && m.leaseId === f.lease.leaseId));
  const commits = f.messages.filter(m => m.action === "commit");
  assert.deepEqual(commits.map(m => m.revision), [0, 1, 2, 3]);
  assert.deepEqual(gunzipSync(Buffer.from(commits[0].archive, "base64")), original);
  assert.deepEqual(gunzipSync(Buffer.from(commits[1].archive, "base64")), updated);
  assert.deepEqual(commits[1].reply, { status: 201, headers: { "content-type": "text/plain" }, body: encode([0, 255, 97]) });
  assert.deepEqual(commits[2].reply, { status: 502, headers: {}, body: "" });
  assert.equal(commits[2].archive, undefined);
  assert.equal(commits[3].archive, undefined);
  assert.equal(commits[3].reply, undefined);
  assert.doesNotMatch(JSON.stringify(f.messages), /canary/);
  assert.match(f.requests[1].headers, /^POST \/write\?q=1 HTTP\/1.1\r\n/);
  assert.doesNotMatch(f.requests[1].headers, /authorization|cookie|proxy/i);
  assert.deepEqual(f.requests[1].body, Buffer.from([0, 10, 255]));
  const [watchdog, app] = f.calls.filter(args => args[0] === "run");
  assert.ok(watchdog.includes("none") && watchdog.includes("--mount") && watchdog.includes("65534:65534"));
  const mount = watchdog[watchdog.indexOf("--mount") + 1];
  assert.match(mount, /^type=volume,target=\/data,volume-nocopy,volume-driver=local,volume-opt=type=tmpfs,/);
  assert.match(mount, /"volume-opt=o=size=32m,nr_inodes=4096,uid=65532,gid=65532,mode=0700,noexec,nosuid,nodev"$/);
  assert.equal(app[app.indexOf("--volumes-from") + 1], watchdog[watchdog.indexOf("--name") + 1]);
  assert.ok(app.includes("65532:65532") && app.includes("--read-only") && app.includes("no-new-privileges"));
  assert.ok(f.calls.every(args => !args.some(arg => ["-p", "--publish", "--privileged", "-v", "--env"].includes(arg))));
  assert.deepEqual(f.calls.filter(args => args[0].endsWith("pause")).map(args => args[0]),
    ["pause", "unpause", "pause", "unpause", "pause", "unpause", "pause"]);
  await f.worker.close();
  assert.deepEqual(f.calls.at(-1).slice(0, 3), ["rm", "-f", "-v"]);
});

test("restore verifies the archive before startup and voluntary departure saves one final frozen copy", async t => {
  let release;
  const f = fixture(t, async data => {
    if (data.action === "restore") return { revision: 8, archive: archive(updated) };
    if (data.action === "next") return new Promise(resolve => { release = resolve; });
    return { revision: data.revision + 1 };
  });
  await until(() => release);
  assert.deepEqual(f.calls.slice(0, 4).map(call => call[0]), ["run", "exec", "exec", "run"]);
  assert.equal(f.calls[1].at(-1), "umask 000; exec tar -xof - -C /data");
  assert.deepEqual(f.calls[2].slice(-6), ["tar", "-cf", "-", "-C", "/data", "."]);
  assert.equal(f.messages[1].revision, 8);
  assert.equal(f.messages[1].archive, undefined);
  const departing = f.worker.drain();
  release({});
  await departing;
  assert.equal(f.messages.at(-1).drain, true);
  assert.equal(f.messages.at(-1).revision, 9);
  assert.equal(f.calls.filter(call => call[0] === "unpause").length, 1);
});

test("an uncertain write never replays, unpauses, or emits ready on a later heartbeat", async t => {
  const f = fixture(t, async data => {
    if (data.action === "restore") return { revision: 0 };
    if (data.action === "next") return { request: { id: randomUUID(), method: "POST", path: "/", headers: {}, body: "" } };
    if (data.reply) throw new Error("canary");
    return { revision: 1 };
  });
  await until(() => f.worker.reports().length);
  f.accept();
  assert.deepEqual(f.worker.reports(), [{ jobId: f.lease.jobId, leaseId: f.lease.leaseId, status: "failed" }]);
  assert.equal(f.messages.filter(m => m.reply).length, 1);
  assert.equal(f.calls.filter(call => call[0] === "unpause").length, 1);
  assert.equal(f.calls.at(-1)[0], "rm");
});

test("an idle app checkpoints autonomous writes and stops if the controller acknowledges a stale revision", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = fixture(t, data => {
    if (data.action === "restore") return { revision: 0 };
    if (data.action === "next") {
      now += 11_000;
      f.setData(updated);
      return {};
    }
    return { revision: 1 }; // Correct initially, stale on the second commit.
  });
  await until(() => f.worker.reports().length);
  assert.equal(f.worker.reports()[0].status, "failed");
  assert.deepEqual(f.messages.map(m => m.action), ["restore", "commit", "next", "commit"]);
  assert.deepEqual(gunzipSync(Buffer.from(f.messages.at(-1).archive, "base64")), updated);
  assert.equal(f.calls.filter(call => call[0] === "unpause").length, 1);
  assert.equal(f.requests.length, 1);
});

test("missing or corrupt archives, links, traversal, truncation and restore mismatches fail before app launch", async t => {
  for (const [saved, options] of [
    [{ revision: 1 }],
    [{ revision: 0, archive: archive(updated) }],
    [{ revision: 1, archive: "corrupt!" }],
    [{ revision: 1, archive: archive(tar(entry("./link", "2"))) }],
    [{ revision: 1, archive: archive(tar(entry("./../../escape", "0"))) }],
    [{ revision: 1, archive: archive(updated.subarray(0, -512)) }],
    [{ revision: 1, archive: archive(updated) }, { corrupt: true }],
    [{ revision: 1, archive: archive(updated) }, { warning: true }],
  ]) {
    const f = fixture(t, () => saved, options);
    await until(() => f.worker.reports().length);
    assert.equal(f.worker.reports()[0].status, "failed");
    assert.equal(f.calls.filter(args => args[0] === "run").length, 1);
    if (!options) assert.ok(f.calls.every(args => args[0] !== "exec"));
    assert.deepEqual(f.messages.map(m => m.action), ["restore"]);
    await f.worker.close();
  }
});

test("portable assignments cannot downgrade to direct previews or smuggle commands and unsafe relay headers", async t => {
  for (const options of [{ worker: { relay: undefined } }, { worker: { lanIp: "10.1.2.3" } }, { engine: { allowed: new Set() } }]) {
    const f = fixture(t, () => ({}), options);
    await until(() => f.worker.reports().length);
    assert.equal(f.worker.reports()[0].status, "failed");
    assert.deepEqual(f.calls, []);
    assert.throws(() => f.accept({ ...f.lease, task: { ...task, portable: undefined } }), /invalid assignment/);
    assert.throws(() => f.accept({ ...f.lease, task: { ...task, command: "sh" } }), /invalid assignment/);
    await f.worker.close();
  }
  for (const extra of [{ path: "//host" }, { headers: { authorization: "secret" } }, { method: "CONNECT" },
    { headers: { accept: "x\r\nHost: canary" } }, { body: encode(Buffer.alloc(1024 * 1024 + 1)) }]) {
    const f = fixture(t, data => data.action === "restore" ? { revision: 0 } : data.action === "commit" ? { revision: 1 } :
      { request: { id: randomUUID(), method: "GET", path: "/", headers: {}, body: "", ...extra } });
    await until(() => f.worker.reports().length);
    assert.equal(f.requests.length, 1); // health check only
    assert.equal(f.worker.reports()[0].status, "failed");
    await f.worker.close();
  }
});

test("join advertises portable Docker by default, binds relay auth to the dashboard, and honors --direct-apps", async t => {
  const dir = await mkdtemp(join(tmpdir(), "switchyard-portable-test-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10 }));
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const token = "sy_device_" + "b".repeat(43);
  const lease = { jobId: randomUUID(), leaseId: randomUUID(), expiresAt: Date.now() + 30_000, ttlMs: 30_000,
    task: { ...task, image: "nginx:alpine", port: 80 } };
  // Intercept child_process in the subprocess so Windows doesn't need a shell
  // shim and this test never depends on or contacts a Docker installation.
  const shim = `
    import cp from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    import { EventEmitter } from "node:events";
    import { PassThrough } from "node:stream";
    cp.spawn = (command, args, { env }) => {
      if (Object.keys(env).some(key => /SWITCHYARD|TOKEN|PROXY/i.test(key))) process.exit(11);
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {},
      });
      queueMicrotask(() => {
        const action = command === "docker" ? args[4] : "gpu";
        if (action === "run" && !args.includes("--mount")) process.exit(12);
        if (action === "run") return child.stdout.write("ready");
        const info = args.includes("{{.CgroupVersion}}") ? process.env.TEST_CGROUP : process.env.HOME;
        child.stdout.end(({ version: "linux", info, image: "sha256:" + "a".repeat(64) })[action]);
        child.emit("close", 0);
      });
      return child;
    };
    syncBuiltinESMExports();
  `;
  const events = [];
  let assignment = lease;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    events.push({ data, path: req.url, headers: req.headers });
    const end = value => res.end(JSON.stringify(value));
    if (data.action === "join") return end({ token, deviceId: randomUUID(), fingerprint });
    if (data.action === "restore") {
      res.writeHead(403);
      return end({ error: "canary rejection" });
    }
    if (data.action === "poll") {
      if (!data.machine.portable) {
        // End this process without revoking the saved direct enrollment.
        res.writeHead(400);
        return end({ error: "canary rejection" });
      }
      const active = !data.reports.length;
      return end({ fingerprint, status: active ? "online" : "revoked", leases: active ? [assignment] : [], pollAfterMs: 100 });
    }
    end({ ok: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port;
  const run = async (args, cgroup = "2") => {
    const child = spawn(process.execPath, ["--import", "data:text/javascript;base64," + encode(shim),
      cli, "join", url, ...args], {
      env: { HOME: dir, USERPROFILE: dir, PATH: dir, SystemRoot: process.env.SystemRoot, TMP: dir, TEMP: dir, TMPDIR: dir,
        TEST_CGROUP: cgroup, SWITCHYARD_CONFIG: join(dir, "config.json"), SWITCHYARD_SESSION_COOKIE: "canary", SWITCHYARD_TEAM_TOKEN: "canary" },
      timeout: 12_000, windowsHide: true,
    });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    child.stdin.on("error", () => {});
    child.stdin.end("sy_pair_" + "p".repeat(32) + "\n");
    const [status] = await once(child, "close");
    assert.doesNotMatch(output, /canary|sy_(device|pair|team)_/i);
    return { status, output };
  };
  assert.match((await run(["--direct-apps"])).output, /requires --allow-apps/);
  const flags = ["--allow-apps", "--docker-socket", "/fake.sock"];
  assert.match((await run(flags, "1")).output, /cgroup v2.*--direct-apps/);
  assert.equal(events.length, 0);
  const portable = await run([...flags, "--pair"]);
  assert.equal(portable.status, 0, portable.output);
  assert.ok(events.filter(e => e.data.machine).every(e => e.data.machine.portable && e.data.machine.docker));
  assert.deepEqual(events.at(-1).data.reports, [{ jobId: lease.jobId, leaseId: lease.leaseId, status: "failed" }]);
  const relay = events.filter(e => e.path === "/api/devices/relay");
  assert.equal(relay.length, 1);
  assert.deepEqual(relay[0].data, { action: "restore", jobId: lease.jobId, leaseId: lease.leaseId });
  assert.equal(relay[0].headers.authorization, "Bearer " + token);
  assert.equal(relay[0].headers.cookie, undefined);
  events.length = 0;
  const direct = await run([...flags, "--direct-apps", "--pair"], "1");
  assert.equal(direct.status, 1, direct.output);
  assert.deepEqual(events.map(e => e.data.action), ["join", "poll", "leave"]);
  assert.ok(events.filter(e => e.data.machine).every(e => e.data.machine.docker && !("portable" in e.data.machine)));
  events.length = 0;
  assignment = { ...lease, leaseId: randomUUID(), task: { kind: "app", image: "nginx:alpine", port: 80 } };
  const resumed = await run(flags);
  assert.equal(resumed.status, 0, resumed.output);
  assert.deepEqual(events.map(e => e.data.action), ["resume", "poll", "poll"]);
  assert.ok(events[1].data.machine.portable);
  assert.deepEqual(events.at(-1).data.reports, [{ jobId: lease.jobId, leaseId: assignment.leaseId, status: "failed" }]);
});
