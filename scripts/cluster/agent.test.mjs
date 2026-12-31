import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createTicket, serve, waitForInterface } from "./agent.mjs";
import { profile, read, save } from "./core.mjs";
import { identity, rpc } from "./transport.mjs";

const host = "127.0.0.1";
const loopback = port => "http://" + host + ":" + port;
const hash = data => createHash("sha256").update(data).digest("hex");

// A pair of byte pipes substitutes for SSH's two forwards. Every handshake,
// certificate check, request, response, and state transition is real.
async function forward(target) {
  const sockets = new Set();
  const server = createServer(client => {
    const port = target();
    if (!port) return client.destroy();
    const peer = connect({ host, port });
    const stop = () => { client.destroy(); peer.destroy(); sockets.delete(client); };
    sockets.add(client);
    for (const socket of [client, peer]) socket.on("error", stop).on("close", stop);
    client.pipe(peer).pipe(client);
  }).listen(0, host);
  await once(server, "listening");
  return {
    port: server.address().port,
    close() {
      const closing = once(server, "close");
      server.close();
      for (const socket of sockets) socket.destroy();
      return closing;
    },
  };
}

function cleanup(home) {
  assert.equal(dirname(realpathSync(home)), realpathSync(tmpdir()));
  assert.match(basename(home), /^sy-agent-/);
  // Takeover intentionally made the restored copies read-only.
  function writable(path) {
    assert.equal(realpathSync(path), path);
    const info = lstatSync(path);
    if (info.isDirectory()) {
      chmodSync(path, 0o700);
      for (const name of readdirSync(path)) writable(join(path, name));
    } else if (info.isFile() && info.nlink === 1) chmodSync(path, 0o600);
  }
  writable(home);
  rmSync(home, { recursive: true, force: true });
}

async function until(description, fn, timeout = 25000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await fn();
    if (result) return result;
    await wait(100);
  } while (Date.now() < deadline);
  assert.fail("Timed out waiting for " + description);
}

function browser(app, token) {
  const origin = loopback(app.uiPort);
  const headers = { "x-switchyard": "1", "sec-fetch-site": "same-origin", authorization: "Bearer " + token };
  async function send(action, body, overrides = {}) {
    const post = body !== undefined;
    const revision = post ? (await (await send("status")).json()).revision : null;
    return fetch(origin + "/api/" + action, {
      method: post ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { ...headers, ...(post && { origin, "content-type": "application/json", "x-switchyard-revision":revision }), ...overrides },
      body: post ? JSON.stringify(body) : undefined,
    });
  }
  async function api(action, body, status = 200) {
    const response = await send(action, body);
    const value = await response.json();
    assert.equal(response.status, status, action + " returned " + response.status + " " + (value.error ?? ""));
    assert.equal(response.headers.get("cache-control"), "no-store");
    return value;
  }
  return { origin, headers, send, api, status: () => api("status") };
}

async function computers(t) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "sy-agent-"));
  const nodes = ["Laptop", "Desktop"].map((name, index) => {
    const root = join(home, name);
    const device = { ...profile(root), name, slots: index ? 4 : 2, connectTo: index ? "" : "test-only" };
    save(join(root, "device.json"), device);
    return { root, device, opened: [], selected: "", index };
  });
  t.after(async () => {
    await Promise.all(nodes.map(n => n.app?.close()));
    await Promise.all(nodes.map(n => n.forward?.close()));
    cleanup(home);
  });
  for (const n of nodes) {
    n.forward = await forward(() => nodes[1 - n.index].app?.rpcPort);
    n.stop = async () => {
      const app = n.app;
      n.app = undefined;
      await app.close();
    };
    n.start = async (uiPort=0) => {
      n.app = await serve({
        root: n.root, uiPort, rpcPort: 0, forward: n.forward.port,
        connection: { tick() {}, ready: signal=>signal, connected() {}, close() {} },
        picker: async () => n.selected, opener: async path => n.opened.push(path),
        period: 200, intervalMs: 60000, graceMs: 500,
      });
      n.ticket = createTicket(n.root);
      Object.assign(n, browser(n.app, n.ticket));
    };
  }
  await Promise.all(nodes.map(n => n.start()));
  return { home, laptop: nodes[0], desktop: nodes[1] };
}

test("a launcher waits for its own service and only recovers a refused connection once", async t=>{
  const { laptop,desktop }=await computers(t);
  const port=laptop.app.uiPort;
  const address=loopback(port)+"/";
  let starts=0;
  const rescue=async root=>{
    assert.equal(root,laptop.root);
    starts++;
    await laptop.start(port);
  };
  assert.equal(await waitForInterface(laptop.root,{port,rescue}),address);
  await assert.rejects(waitForInterface(desktop.root,{port,rescue}),/Another service/);
  assert.equal((await fetch(address+"ready",{method:"HEAD",headers:{
    origin:address,"x-switchyard-challenge":"x".repeat(43),
  }})).status,403);
  assert.equal(starts,0);
  await laptop.stop();
  assert.equal(await waitForInterface(laptop.root,{port,rescue}),address);
  assert.equal(starts,1);
  assert.equal((await laptop.status()).self.id,laptop.device.id);
});

async function together(a, b) {
  return until("authenticated heartbeats on both devices", async () => {
    const [one, two] = await Promise.all([a.status(), b.status()]);
    if (!one.peer?.online || !two.peer?.online) return;
    for (const [view, other] of [[one, b], [two, a]]) {
      assert.equal(view.peer.id, other.device.id);
      assert.equal(view.peer.name, other.device.name);
      assert.equal(view.peer.slots, other.device.slots);
      assert.equal(view.peer.slots + view.self.slots, 6);
      assert.ok(view.peer.memoryBytes >= view.peer.freeBytes && view.peer.cpus > 0);
      assert.ok(!JSON.stringify(view).includes(other.device.key));
    }
    return [one, two];
  });
}

async function pair(a, b) {
  const { code } = await b.api("invite", {});
  assert.match(code, /^\d{8}$/);
  await a.api("pair", { code: "00000000" }, 409);
  await a.api("pair", { code });
  assert.equal((await a.status()).requesting.name, b.device.name);
  assert.deepEqual((await b.status()).pending, { code, name: a.device.name });
  await a.api("check", {}, 409);
  await b.api("approve", {});
  await together(a, b);
  return code;
}

test("endpoint access belongs to one approved pair, never status or a replacement peer", {timeout:45000},async t=>{
  const {laptop:a,desktop:b}=await computers(t);
  await pair(a,b);
  const epoch=(await a.status()).revision;
  const key="z".repeat(43);
  const location=join(a.root,"pairs",epoch,"workloads.json");
  await a.stop();
  const socket=createServer().listen(0,host);
  await once(socket,"listening");
  const port=socket.address().port;
  await new Promise(resolve=>socket.close(resolve));
  save(location,{epoch,peer:b.device.id,apps:[{id:"sample",port,backendPort:port===49807?49808:49807,token:key}]});
  await a.start();
  await together(a,b);
  const view=await a.status();
  assert.equal(view.apps.length,1);
  assert.equal(view.apps[0].enabled,true);
  assert.ok(!JSON.stringify(view).includes(key));
  assert.deepEqual(await a.api("accessKey",{id:"sample"}),{token:key});
  await b.api("accessKey",{id:"sample"},404);
  await a.api("pause",{paused:true});
  await a.api("accessKey",{id:"sample"},423);
  await a.api("pause",{paused:false});
  await a.stop();
  save(location,{...read(location),epoch:b.device.id});
  await a.start();
  await together(a,b);
  const refused=await a.status();
  assert.equal(refused.apps.length,0);
  assert.equal(refused.serviceWarnings.length,1);
  await a.api("accessKey",{id:"sample"},404);
});

function notesAt(directory) {
  const file = join(directory, "workspace.sqlite");
  const db = new DatabaseSync(pathToFileURL(file).href + "?mode=ro&immutable=1", { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    return db.prepare("SELECT text FROM notes ORDER BY text").all().map(row => row.text);
  } finally { db.close(); }
}

test("local browser boundaries, paired services and offline recovery", { timeout: 120000 }, async t => {
  const { home, laptop: a, desktop: b } = await computers(t);
  const project = join(home, "Example");
  mkdirSync(project);
  writeFileSync(join(project, "readme.txt"), "known project bytes");
  const other = join(home, "unselected.txt");
  writeFileSync(other, "keep this separate");

  await t.test("only a local authorized browser can change state", async () => {
    const landing = await fetch(a.origin);
    const html = await landing.text();
    assert.match(html, /Linked computers · Switchyard/);
    assert.match(html, /sessionStorage/);
    assert.match(landing.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.ok(!html.includes(a.ticket) && !html.includes(a.device.key));
    const noToken = await fetch(a.origin + "/api/status", { headers: { "x-switchyard": "1" } });
    assert.equal(noToken.status, 401);
    assert.equal((await a.send("invite", {}, { authorization: "" })).status, 401);
    assert.equal((await a.send("status", undefined, { authorization: "Bearer " + a.device.key })).status, 401);
    assert.equal((await a.send("status", undefined, { authorization: "Bearer " + b.ticket })).status, 401);
    assert.equal((await a.send("invite", {}, { origin: b.origin })).status, 403);
    assert.equal((await a.send("invite", {}, { "sec-fetch-site": "cross-site" })).status, 403);
    assert.equal((await a.send("invite", {}, { "x-switchyard-revision": "obsolete" })).status, 409);
    assert.equal((await a.send("invite", {}, { "content-type": "text/plain" })).status, 403);
    // fetch normalizes the Host header. The native client sends it verbatim.
    const req = request(a.origin + "/api/status", { headers: { ...a.headers, host: "unexpected.invalid" } });
    const response = once(req, "response");
    req.end();
    const [denied] = await response;
    denied.resume();
    assert.equal(denied.statusCode, 403);
    assert.equal((await a.status()).invite, undefined);
    assert.equal((await b.status()).peer, null);
    const launch = read(join(a.root, "launches", hash(a.ticket)));
    assert.equal(launch.redeemed, true);
    assert.ok(launch.until > Date.now());
  });

  const code = await pair(a, b);
  const saved = read(join(a.root, "pair.json")).pair;
  const key = await identity(a.root);
  assert.equal(saved.pin, (await identity(b.root)).fingerprint);
  const oldAccess = () => rpc(key, b.app.rpcPort, saved.pin, "/jobs/sync", {
    method: "POST", headers: { "x-switchyard-pair": saved.id }, body: "{}",
  });
  const note = "A note from the first machine";
  const reply = "B note from the second machine";
  const pending = "C added while the first machine was off";
  let projectId;

  await t.test("pause blocks shared work, and only the native picker can approve a folder", async () => {
    await a.api("pause", { paused: true });
    await until("remote pause", async () => (await b.status()).peer.paused);
    await a.api("check", {}, 423);
    await b.api("check", {}, 423);
    assert.equal((await oldAccess()).status, 423);
    await a.api("note", { text: note });
    assert.deepEqual((await b.status()).notes, []);
    await a.api("pause", { paused: false });
    await until("workspace note", async () => (await b.status()).notes.some(n => n.text === note));
    await b.api("note", { text: reply });
    await until("remote note", async () => (await a.status()).notes.some(n => n.text === reply));
    await a.api("addProject", { path: home });
    assert.deepEqual((await a.status()).projects, []);
    a.selected = project;
    projectId = (await a.api("addProject", { path: home })).id;
    assert.deepEqual((await a.status()).projects, [{ id: projectId, label: "Example", kind: "folder" }]);
    await b.api("restore", { id: "../" + basename(other) }, 404);
    await b.api("openCopy", { id: other }, 404);
    assert.deepEqual(b.opened, []);
  });

  await t.test("a file manifest and the 2 + 4 job complete through authenticated routes", async () => {
    const file = { name: "readme.txt", data: Buffer.from("bytes").toString("base64"), sha256: hash("bytes") };
    await b.api("verify", { kind: "verify", files: [{ ...file, name: "../outside" }] }, 400);
    const verified = await b.api("verify", { kind: "verify", files: [file, { ...file, name: "second" }] });
    const job = await a.api("check", {});
    assert.equal(job.replicated, true);
    for (const node of [a, b]) {
      const status = await until("both verified jobs", async () => {
        const { jobs } = (await node.status()).jobs;
        return jobs.length === 2 && jobs.every(j => j.state === "done") && jobs;
      });
      const result = status.find(j => j.id === job.id);
      assert.equal(result.count, 5761455);
      assert.deepEqual(result.byDevice, { [a.device.id]: 24, [b.device.id]: 48 });
      assert.equal(status.find(j => j.id === verified.id).verified, true);
    }
  });

  await a.api("backup", {});
  await until("verified project and notes", async () => {
    const { backup } = await a.status();
    return backup.state === "ready" && [projectId, "workspace"].every(id =>
      backup.outgoing.some(r => r.sourceId === id && r.verifiedAt && r.healthy));
  });
  const firstProject = (await b.status()).backup.incoming.find(row => row.sourceId === projectId);
  writeFileSync(join(project, "readme.txt"), "later project bytes");
  await a.api("backup", {});
  await until("an independent second project version", async () => {
    const { backup } = await b.status();
    return backup.incoming.some(row => row.sourceId === projectId && row.id !== firstProject.id && row.verifiedAt);
  });
  const interrupted = await a.api("check", {});
  await until("partly finished replicated job", async () => {
    const job = (await b.status()).jobs.jobs.find(j => j.id === interrupted.id);
    return job?.byDevice[a.device.id] > 0 && job.completed < job.total;
  });
  await a.stop();
  await t.test("survivor completes missing work and opens read-only copies with the origin off", async () => {
    const offline = await until("takeover after missed heartbeats", async () => {
      const state = await b.status();
      const job = state.jobs.jobs.find(j => j.id === interrupted.id);
      return !state.peer.online && state.takeover.state === "ready" && job.state === "done" && state;
    });
    const job = offline.jobs.jobs.find(j => j.id === interrupted.id);
    assert.ok(job.takeovers > 0 && job.byDevice[a.device.id] > 0);
    assert.equal(job.count, 5761455);
    const copy = id => offline.takeover.copies.find(row => row.sourceId === id);
    const workspace = copy("workspace");
    assert.equal(workspace.readOnly, true);
    assert.deepEqual(notesAt(workspace.directory), [note, reply]);
    const recovered = copy(projectId);
    assert.deepEqual(readdirSync(recovered.directory), ["readme.txt"]);
    assert.equal(readFileSync(join(recovered.directory, "readme.txt"), "utf8"), "later project bytes");
    assert.equal(lstatSync(join(recovered.directory, "readme.txt")).mode & 0o222, 0);
    await b.api("openCopy", { id: recovered.id, directory: home });
    assert.deepEqual(b.opened, [recovered.directory]);
    const manual = await b.api("restore", { id: workspace.id, directory: home });
    assert.notEqual(manual.directory, workspace.directory);
    assert.notEqual(manual.directory, home);
    assert.deepEqual(notesAt(manual.directory), [note, reply]);
    const earlier = await b.api("restore", { id: firstProject.id });
    assert.equal(readFileSync(join(earlier.directory, "Project", "readme.txt"), "utf8"), "known project bytes");
    await b.api("note", { text: pending });
    assert.deepEqual(notesAt(workspace.directory), [note, reply]);
    assert.equal(readFileSync(other, "utf8"), "keep this separate");
  });

  await t.test("restart resumes the same pair and reconciles jobs without duplicate notes", async () => {
    await a.start();
    await together(a, b);
    assert.deepEqual(read(join(a.root, "pair.json")).pair, saved);
    await until("reconciled job and offline note", async () => {
      const state = await a.status();
      return state.jobs.jobs.find(j => j.id === interrupted.id)?.verified && state.notes.some(n => n.text === pending);
    });
    await b.stop();
    await b.start();
    const views = await together(a, b);
    for (const view of views) {
      assert.equal(view.jobs.jobs.length, 3);
      assert.deepEqual(view.notes.map(n => n.text).sort(), [note, reply, pending]);
    }
    assert.equal(views[0].projects[0].id, projectId);
    // The heartbeat can return while the desktop is still checking recovery
    // receipts in workers. Wait for verification to finish before counting.
    const recovery = await until("desktop recovery checks after restart", async () => {
      const view = await b.status();
      return view.peer?.online && view.takeover.state === "online" && view.takeover;
    });
    assert.equal(recovery.copies.length, 2);
    assert.deepEqual(recovery.copies.map(c => c.sourceId).sort(), [projectId, "workspace"].sort());
    assert.ok(recovery.copies.every(c => c.readOnly));
    const workspace = recovery.copies.find(c => c.sourceId === "workspace");
    const recovered = recovery.copies.find(c => c.sourceId === projectId);
    assert.deepEqual(notesAt(workspace.directory), [note, reply]);
    assert.equal(readFileSync(join(recovered.directory, "readme.txt"), "utf8"), "later project bytes");
  });

  await t.test("unlink fences the old session and fresh approval cannot reuse prior state", async () => {
    await a.api("unlink", {});
    await until("both links revoked", async () => !(await a.status()).peer && !(await b.status()).peer);
    await a.api("pair", { code }, 409);
    await b.api("check", {}, 409);
    assert.equal((await oldAccess()).status, 403);
    await pair(a, b);
    assert.notEqual(read(join(a.root, "pair.json")).pair.epoch, saved.epoch);
    assert.equal((await oldAccess()).status, 403);
    for (const view of await together(a, b)) {
      assert.deepEqual(view.notes, []);
      assert.deepEqual(view.projects, []);
      assert.deepEqual(view.jobs.jobs, []);
      assert.deepEqual(view.takeover.copies, []);
    }
    assert.equal(readFileSync(join(project, "readme.txt"), "utf8"), "later project bytes");
  });
});
