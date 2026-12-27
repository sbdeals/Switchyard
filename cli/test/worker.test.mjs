import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  dashboardOrigin, discoverModels, healthy, hubImage, inferLocal, localEngine, localProvider,
  previewArgs, previewImages, previewServer, probeEnvironment, WorkerLeases,
} from "../dist/lib.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const pair = "sy_pair_" + "a".repeat(32);
const device = "sy_device_" + "b".repeat(43);
const fingerprint = "AAAA-1111-2222-3333";
const mcp = "sy_mcp_" + "x".repeat(43);
const forbidden = /sy_(?:device|team|pair|mcp)_|canary/i;

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return "http://127.0.0.1:" + server.address().port;
}
function json(res, value, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
}
async function body(req) {
  let data = "";
  for await (const chunk of req) data += chunk;
  return data && JSON.parse(data);
}
async function worker(t) {
  const dir = await mkdtemp(join(tmpdir(), "switchyard-worker-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10 }));
  function launch(args, input) {
    const child = spawn(process.execPath, [cli, "join", ...args], {
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        HOME: dir, USERPROFILE: dir, SWITCHYARD_CONFIG: join(dir, "config.json"),
        SWITCHYARD_SESSION_COOKIE: "session-canary".repeat(5), SWITCHYARD_TEAM_TOKEN: "sy_team_" + "t".repeat(43),
      }, windowsHide: true, timeout: 20_000,
    });
    t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
    let output = "";
    child.stderr.on("data", chunk => { output += chunk; });
    child.stdout.on("data", chunk => { output += chunk; });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    const result = once(child, "close").then(([status, signal]) => {
      assert.equal(signal, null, output);
      assert.doesNotMatch(output, forbidden);
      return { status, output };
    });
    return { child, result };
  }
  return { dir: join(dir, "devices"), launch };
}
const task = { kind: "ai", model: "local:1", prompt: "canary prompt" };
const lease = { jobId: randomUUID(), leaseId: randomUUID(), task, ttlMs: 20_000, expiresAt: Date.now() + 20_000 };
const poll = { fingerprint, status: "online", leases: [lease], pollAfterMs: 100 };

test("join pairs over stdin, polls with compute credentials only, runs a local model and resumes until revoked", async t => {
  const { dir, launch } = await worker(t);
  const sent = [];
  let phase = "pending";
  const origin = await listen(t, createServer(async (req, res) => {
    const data = await body(req);
    sent.push({ data, path: req.url, headers: req.headers });
    if (req.url === "/api/tags") return json(res, { models: [{ name: task.model }] });
    if (req.url === "/api/chat") return json(res, { done: true, done_reason: "stop", message: { content: "canary answer" } });
    if (data.action === "join") return json(res, { deviceId: randomUUID(), token: device, fingerprint });
    if (data.action === "leave") return json(res, { ok: true });
    if (data.action === "resume") return json(res, { ok: true });
    if (phase === "pending") {
      phase = "approved";
      return json(res, { ...poll, status: "pending", leases: [] });
    }
    if (phase === "revoked") return json(res, { error: "canary backend diagnostic" }, 403);
    if (data.reports.length) {
      phase = "revoked";
      return json(res, { error: "canary backend diagnostic" }, 400);
    }
    return json(res, poll);
  }));
  const result = await launch([origin, "--name", "Little server", "--ollama", origin], pair + "\n").result;
  assert.equal(result.status, 1);
  assert.match(result.output, /AAAA-1111-2222-3333.*\nDevice pending\.\nDevice online\./);
  assert.equal(phase, "revoked");
  const entries = await readdir(dir);
  assert.equal(entries.length, 1);
  const file = join(dir, entries[0]);
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.equal(saved.origin, origin);
  assert.equal(saved.session.token, device);
  assert.doesNotMatch(JSON.stringify(saved), /sy_pair_|sy_team_|canary/);
  if (process.platform !== "win32") {
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    await chmod(file, 0o644);
    assert.match((await launch([origin]).result).output, /unsafe permissions/);
    await chmod(file, 0o600);
  }
  assert.match((await launch([origin]).result).output, /expired or revoked/);
  assert.deepEqual(sent.at(-2).data, { action: "resume" });
  assert.equal(sent.at(-1).data.action, "poll");
  assert.deepEqual(await readdir(dir), []);
  assert.equal(sent.filter(({ data }) => data.action === "join").length, 1);
  assert.equal(sent.filter(({ data }) => data.action === "leave").length, 1);
  assert.equal(sent.filter(({ path }) => path === "/api/chat").length, 1);
  assert.deepEqual(sent.find(({ path }) => path === "/api/chat").data, {
    model: task.model, stream: false, messages: [{ role: "user", content: task.prompt }], options: { num_predict: 2048 },
  });
  const joined = sent.find(({ data }) => data.action === "join").data;
  assert.equal(joined.name, "Little server");
  assert.equal(joined.machine.docker, false);
  assert.deepEqual(joined.machine.models, [task.model]);
  assert.ok(joined.machine.cpus > 0 && joined.machine.ramBytes > 0 && joined.machine.ip);
  assert.deepEqual(sent.flatMap(({ data }) => data.reports ?? []),
    [{ jobId: lease.jobId, leaseId: lease.leaseId, status: "done", result: "canary answer" }]);
  for (const { data, path, headers } of sent) {
    assert.equal(headers.cookie, undefined);
    assert.equal(headers.origin, undefined);
    assert.equal(headers["x-switchyard-ai-probe"], data.action === "poll" ? "1" : undefined);
    assert.equal(headers.authorization, path !== "/api/devices/worker" ? undefined :
      "Bearer " + (data.action === "join" ? pair : device));
  }
});

test("SIGTERM interrupts a pending poll and announces departure", { skip: process.platform === "win32" }, async t => {
  const { launch } = await worker(t);
  const actions = [];
  const origin = await listen(t, createServer(async (req, res) => {
    const data = await body(req);
    actions.push(data.action);
    if (data.action === "join") json(res, { deviceId: randomUUID(), token: device, fingerprint });
    else if (data.action === "poll") running.child.kill("SIGTERM");
    else json(res, { ok: true });
  }));
  const running = launch([origin], pair);
  assert.equal((await running.result).status, 0);
  assert.deepEqual(actions, ["join", "poll", "leave"]);
});

test("origins reject insecure connections, userinfo and paths, and workers never follow redirects", async t => {
  for (const raw of ["http://192.168.1.1", "http://localhost.evil", "https://localhost/api", "http://localhost:0",
    "https://canary@example.test", "https://example.test#canary", "https://example.test?canary",
    "https://example.test/../", "file:///tmp/canary", "http://[::ffff:1.2.3.4]"]) {
    assert.throws(() => dashboardOrigin(raw), e => !/canary/.test(e.message));
  }
  assert.equal(dashboardOrigin("http://[::1]:3001/"), "http://[::1]:3001");
  assert.equal(dashboardOrigin("https://dash.example:443"), "https://dash.example");
  assert.throws(() => localProvider("ollama", "https://untrusted.example"));
  const { launch } = await worker(t);
  const paths = [];
  const origin = await listen(t, createServer((req, res) => {
    paths.push(req.url);
    res.writeHead(307, { location: origin + "/leaked?canary" }).end();
  }));
  assert.equal((await launch([origin, "--code=" + pair]).result).status, 1);
  assert.equal((await launch([origin, "--name", "test" + mcp], pair).result).status, 1);
  assert.equal((await launch([origin], pair).result).status, 1);
  assert.deepEqual(paths, ["/api/devices/worker"]);
});

test("the OpenAI-compatible worker advertises safe names and expires withdrawn or unrenewed work", { timeout: 30_000 }, async t => {
  const requests = [];
  let received;
  const held = new Promise(resolve => { received = resolve; });
  const origin = await listen(t, createServer(async (req, res) => {
    requests.push({ path: req.url, data: await body(req) });
    if (req.url === "/v1/models") {
      return json(res, { data: ["normal", "normal", "\nunsafe", device, mcp, "bad\u202e", "hold"].map(id => ({ id })) });
    }
    if (requests.at(-1).data.model === "hold") received();
    else json(res, { choices: [{ finish_reason: "stop", message: { content: "Hello" } }] });
  }));
  const provider = localProvider("openai", origin + "/v1/");
  const models = await discoverModels([provider], AbortSignal.timeout(4000));
  assert.deepEqual([...models.keys()], ["normal", "hold"]);
  assert.equal(await inferLocal(provider, { ...task, model: "normal" }, AbortSignal.timeout(4000)), "Hello");
  assert.equal(requests[1].path, "/v1/chat/completions");
  assert.equal(requests[1].data.max_tokens, 2048);
  const leases = new WorkerLeases({ fingerprint, slots: 1 });
  t.after(() => leases.close());
  const waiting = { ...lease, task: { ...task, model: "hold" } };
  const accept = item => leases.accept({ ...poll, leases: [item] }, Date.now(), models);
  accept(waiting);
  accept(waiting);
  assert.throws(() => accept({ ...waiting, task }), /invalid assignment/);
  await held;
  leases.accept({ ...poll, leases: [] }, Date.now(), models);
  await leases.close();
  assert.deepEqual(leases.reports(), []);
  assert.equal(requests.length, 3);
  accept({ ...lease, ttlMs: 50 });
  assert.deepEqual(leases.reports().map(r => r.status), ["failed"]);
  await delay(100);
  assert.deepEqual(leases.reports(), []);
  const preview = { ...lease, task: { kind: "app", image: "nginx:alpine", port: 80 } };
  accept(preview);
  assert.deepEqual(leases.reports().map(r => r.status), ["failed"]);
  for (const unsafe of [
    { ...poll, status: "pending" }, { ...poll, fingerprint: "0000-0000-0000-0000" },
    { ...poll, leases: [lease, lease] }, { ...poll, leases: [{ ...lease, ttlMs: 30_001 }] },
    { ...poll, leases: [{ ...lease, task: { ...task, prompt: mcp } }] },
    { ...poll, leases: [{ ...preview, task: { ...preview.task, env: { PRIVILEGED: true } } }] },
  ]) assert.throws(() => leases.accept(unsafe, Date.now(), models), /invalid assignment/);
});

test("preview arguments constrain public images, isolate resources and omit host credentials", () => {
  assert.deepEqual([...previewImages([])], ["nginx:alpine", "traefik/whoami:v1.11.0"]);
  assert.ok(previewImages(["studio/web:1"]).has("studio/web:1"));
  assert.ok(!previewImages(["studio/web:1"]).has("studio/web:2"));
  assert.throws(() => previewImages(["unversioned"]));
  assert.throws(() => previewImages(["studio/web:" + mcp]));
  assert.equal(hubImage("nginx:alpine"), "docker.io/library/nginx:alpine");
  assert.equal(hubImage("demo/web"), "docker.io/demo/web");
  for (const bad of ["localhost/app", "example.com/app", "a/b/c", "-v", "a b", "nginx;id", "demo/../host", "127.0.0.1:5000/app"]) {
    assert.throws(() => hubImage(bad));
  }
  assert.ok(Object.keys(probeEnvironment()).every(key => !/token|key|proxy|switchyard|docker/i.test(key)));
  const args = previewArgs("one", "relay", "sha256:" + "a".repeat(64));
  for (const value of ["--read-only", "--cap-drop", "ALL", "no-new-privileges", "--pids-limit",
    "--memory", "--cpus", "--user", "container:relay", "--rm", "traefik.enable=false"]) assert.ok(args.includes(value));
  for (const value of ["-v", "-p", "--publish", "--privileged", "--env", "--mount", "--volume", "--device"]) {
    assert.ok(!args.includes(value));
  }
});

test("the preview HTTP relay strips browser credentials, redirects and cookies in both directions", async t => {
  let forwarded;
  const app = await listen(t, createServer((req, res) => {
    forwarded = req.headers;
    res.writeHead(200, {
      "Content-Type": "text/plain", "Set-Cookie": "session=canary", Location: "http://untrusted.example",
      "Content-Security-Policy": "default-src *",
    }).end("Preview works");
  }));
  const proxy = await listen(t, previewServer(() => {
    const connection = connect(Number(new URL(app).port), "127.0.0.1");
    return Duplex.from({ readable: connection, writable: connection });
  }));
  const result = await fetch(proxy, { headers: { Cookie: "session=canary", Authorization: "Bearer canary", Origin: "http://canary" } });
  assert.equal(await result.text(), "Preview works");
  assert.equal(result.headers.get("set-cookie"), null);
  assert.equal(result.headers.get("location"), null);
  assert.match(result.headers.get("content-security-policy"), /sandbox/);
  assert.doesNotMatch(result.headers.get("content-security-policy"), /allow-same-origin/);
  assert.doesNotMatch(JSON.stringify(forwarded), /canary/);
});

test("only an explicit probe can acknowledge a length-limited completion, without returning any model text", async t => {
  const requests = [];
  const origin = await listen(t, createServer(async (req, res) => {
    requests.push(await body(req));
    const message = { role: "assistant", content: "private canary" };
    json(res, req.url === "/api/chat" ? { done: true, done_reason: "length", message }
      : { choices: [{ finish_reason: "length", message }] });
  }));
  const models = new Map([[task.model, localProvider("openai", origin)]]);
  const leases = new WorkerLeases({ fingerprint, slots: 2 });
  t.after(() => leases.close());
  const probe = { ...lease, jobId: randomUUID(), leaseId: randomUUID(), task: { ...task, probe: true } };
  leases.accept({ ...poll, leases: [probe, lease] }, Date.now(), models);
  for (let i = 0; i < 200 && leases.reports().length < 2; i++) await delay(10);
  assert.deepEqual(leases.reports(), [
    { jobId: probe.jobId, leaseId: probe.leaseId, status: "done", result: "OK" },
    { jobId: lease.jobId, leaseId: lease.leaseId, status: "failed" },
  ]);
  assert.deepEqual(requests.map(req => req.max_tokens).sort((a, b) => a - b), [64, 2048]);
  assert.throws(() => leases.accept({ ...poll, leases: [{ ...lease, task: probe.task }] }, Date.now(), models),
    /invalid assignment/);
  assert.equal(await inferLocal(localProvider("ollama", origin), probe.task, AbortSignal.timeout(3000)), "OK");
  assert.equal(requests.at(-1).options.num_predict, 64);
});

test("workers refuse truncated, tool-bearing, credential-bearing and oversized completions", async t => {
  const message = { content: "partial" };
  let response;
  let requests = 0;
  const origin = await listen(t, createServer((req, res) => {
    requests++;
    json(res, response);
  }));
  const openai = localProvider("openai", origin);
  const ollama = localProvider("ollama", origin);
  const run = provider => inferLocal(provider, task, AbortSignal.timeout(3000));
  const probe = provider => inferLocal(provider, { ...task, probe: true }, AbortSignal.timeout(3000));
  const complete = { finish_reason: "stop", message };
  for (const choice of [
    { message }, { finish_reason: "length", message },
    { ...complete, message: { ...message, tool_calls: [{}] } },
    { ...complete, message: { ...message, function_call: {} } },
    { ...complete, message: { content: "a".repeat(64_001) } },
    { ...complete, message: { content: "x\n".repeat(32_000) } },
    { ...complete, message: { content: "hidden " + mcp } },
  ]) {
    response = { choices: [choice] };
    await assert.rejects(run(openai), /Invalid completion/);
  }
  for (const invalid of [
    { done: false, message }, { done: true, message }, { done: true, done_reason: "length", message },
    { done: true, done_reason: "stop", message: { ...message, tool_calls: [{}] } },
    { done: true, done_reason: "stop", message: { content: device } },
  ]) {
    response = invalid;
    await assert.rejects(run(ollama), /Invalid completion/);
  }
  const partial = { finish_reason: "length", message };
  for (const bad of [
    { choices: [partial, partial] }, { choices: [partial], error: "canary" },
    { choices: [{ ...partial, function_call: {} }] }, { choices: [{ ...partial, finish_reason: "tool_calls" }] },
    ...[
      { content: "  \t" }, { content: "\u200b" }, { content: mcp }, { content: "x".repeat(64_001) }, { content: "x\n".repeat(32_000) },
      { ...message, refusal: "denied" }, { ...message, tool_calls: [{}] }, { ...message, role: "user" },
      { ...message, metadata: { function_call: {} } },
    ].map(message => ({ choices: [{ ...partial, message }] })),
  ]) {
    response = bad;
    await assert.rejects(probe(openai), /Invalid completion/);
  }
  for (const invalid of [{ done: false, done_reason: "length", message }, { done: true, message }]) {
    response = invalid;
    await assert.rejects(probe(ollama), /Invalid completion/);
  }
  const before = requests;
  await assert.rejects(inferLocal(openai, { ...task, prompt: mcp }, AbortSignal.timeout(3000)), /Invalid request/);
  assert.equal(requests, before);
});

test("only 2xx responses are healthy and preview probes never follow redirects", async t => {
  const paths = [];
  let status;
  const origin = await listen(t, createServer((req, res) => {
    paths.push(req.url);
    res.writeHead(status, { location: "/another" }).end();
  }));
  for (status of [200, 204, 301, 302, 304, 400, 404, 500]) {
    const ok = await healthy(Number(new URL(origin).port), "127.0.0.1", AbortSignal.timeout(4000));
    assert.equal(ok, status >= 200 && status < 300);
  }
  assert.ok(paths.every(path => path === "/"));
});

test("only approved images run and cancelling one preview leaves a concurrent helper pull alive", {
  skip: process.platform === "win32",
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "switchyard-engine-"));
  const log = join(dir, "calls");
  const id = "sha256:" + "b".repeat(64);
  const saved = { PATH: process.env.PATH, DOCKER_HOST: process.env.DOCKER_HOST, DOCKER_CONTEXT: process.env.DOCKER_CONTEXT };
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, "docker"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(6);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[0] === "version") console.log("linux");
else if (args[0] === "info") console.log(${JSON.stringify(dir)});
else if (args[0] === "image") console.log(${JSON.stringify(id)});
else if (args[0] !== "pull") process.exitCode = 1;
`, { mode: 0o700 });
  process.env.PATH = dir + delimiter + process.env.PATH;
  process.env.DOCKER_HOST = "unix:///fake";
  delete process.env.DOCKER_CONTEXT;
  const engine = await localEngine(["studio/web:1"]);
  t.after(engine.dispose);
  const signal = AbortSignal.timeout(30_000);
  assert.equal(await engine.imageId("studio/web:1", signal), id);
  await assert.rejects(engine.imageId("studio/web:2", signal), /not approved/);
  assert.equal(await engine.imageId("nginx:alpine", signal), id);
  assert.equal(await engine.imageId("nginx:alpine", signal), id);
  const firstLease = new AbortController();
  const first = engine.imageId("busybox:1.37", firstLease.signal);
  const second = engine.imageId("busybox:1.37", signal);
  firstLease.abort();
  await assert.rejects(first, { name: "AbortError" });
  assert.equal(await second, id);
  const calls = (await readFile(log, "utf8")).trim().split("\n").map(row => JSON.parse(row));
  assert.deepEqual(calls.filter(args => args[0] === "pull"), [
    ["pull", "--quiet", "docker.io/library/nginx:alpine"], ["pull", "--quiet", "docker.io/library/busybox:1.37"],
  ]);
  assert.deepEqual(calls.filter(args => args[0] === "image").map(args => args.at(-1)),
    ["docker.io/studio/web:1", "docker.io/library/nginx:alpine", "docker.io/library/busybox:1.37"]);
  assert.ok(!JSON.stringify(calls).includes("prune"));
});
