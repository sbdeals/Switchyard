import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJobs } from "./jobs.mjs";

async function devices(t, slots = [2, 4]) {
  const root = await mkdtemp(join(tmpdir(), "switchyard-jobs-"));
  const nodes = [], urls = [], servers = [];
  let time = 100_000, offline = false;
  t.after(async () => {
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
    await Promise.all(nodes.map(n => n.close()));
    await rm(root, { recursive: true, force: true });
  });
  function config(i) {
    return { root: join(root, String(i)), selfId: String(i), peerId: String(1 - i), slots: slots[i], peerSlots: slots[1 - i] };
  }
  const messages = [];
  function open(i) {
    nodes[i] = createJobs({ ...config(i), now: () => time, remote: (path, options) => {
      if (offline) throw new Error("disconnected");
      messages.push(JSON.parse(options.body));
      return fetch(urls[1 - i] + path, options);
    } });
  }
  for (const i of [0, 1]) {
    open(i);
    const server = createServer((req, res) => nodes[i].handle(req, res, req.url)).listen(0, "127.0.0.1");
    servers.push(server);
    await once(server, "listening");
    urls.push("http://127.0.0.1:" + server.address().port);
  }
  const wave = async () => { time += 1000; await Promise.all(nodes.map(n => n.tick())); };
  const read = (i, id) => nodes[i].status().jobs.find(j => j.id === id);
  return { nodes, open, config, urls, messages, read, wave,
    advance: ms => { time += ms; }, disconnect: disconnected => { offline = disconnected; } };
}

test("2 + 4 slots verify a combined result from either host, and replays do no work", async t => {
  const { nodes, wave, read, messages, urls } = await devices(t);
  for (const host of [0, 1]) {
    const { id, replicated } = await nodes[host].start({ limit: 1_000_000 });
    assert.equal(replicated, true);
    const first = messages.at(-1);
    assert.equal(read(1 - host, id).completed, 0);
    await wave();
    assert.deepEqual(read(host, id).byDevice, { 0: 2, 1: 4 });
    await wave();
    const result = read(host, id);
    assert.equal(result.count, 78498);
    assert.equal(result.verified, true);
    assert.equal(result.takeovers, 0);
    assert.deepEqual(result.byDevice, { 0: 4, 1: 8 });
    assert.deepEqual(result, read(1 - host, id));
    const replay = await fetch(urls[1 - host] + "/jobs/sync", { method: "POST", body: JSON.stringify(first) });
    assert.equal(replay.status, 200);
    assert.deepEqual(read(1 - host, id), result);
  }
});

test("restore a killed origin from the surviving checkpoint in either direction", async t => {
  const { nodes, open, urls, config, advance, disconnect, read } = await devices(t, [1, 2]);
  for (const origin of [0, 1]) {
    const survivor = 1 - origin;
    await nodes[origin].close();
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { createJobs } from ${JSON.stringify(new URL("./jobs.mjs", import.meta.url).href)};
      const jobs = createJobs({ ...${JSON.stringify(config(origin))}, now: () => 100000,
        remote: (path, options) => fetch(${JSON.stringify(urls[survivor])} + path, options) });
      const { id } = await jobs.start({ limit: 10000000 });
      await jobs.tick();
      process.send(id);
      setInterval(() => {}, 10000);
    `], { windowsHide: true, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    t.after(() => { if (child.exitCode === null && !child.killed) child.kill("SIGKILL"); });
    const [id] = await once(child, "message", { signal: AbortSignal.timeout(15_000) });
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
    disconnect(true);
    const saved = read(survivor, id);
    assert.equal(saved.completed, config(origin).slots);
    advance(5001);
    for (let n = 0; n < 15 && read(survivor, id).state !== "done"; n++) await nodes[survivor].tick();
    const finished = read(survivor, id);
    assert.equal(finished.count, 664579);
    assert.equal(finished.takeovers, saved.completed * 3);
    assert.equal(finished.byDevice[origin], saved.completed);
    open(origin);
    disconnect(false);
    await nodes[origin].tick();
    assert.deepEqual(read(origin, id), finished);
    assert.equal(nodes[origin].status().running, 0);
  }
});

test("reconcile a split network with simultaneous takeovers, without double counting", async t => {
  const { nodes, wave, read, disconnect, advance } = await devices(t, [1, 1]);
  const { id } = await nodes[0].start({ limit: 1_000_000 });
  disconnect(true);
  await wave();
  assert.equal(read(0, id).completed, 1);
  advance(5001);
  for (let i = 0; i < 3; i++) await wave();
  for (const i of [0, 1]) assert.equal(read(i, id).takeovers, 2);
  disconnect(false);
  await wave();
  assert.equal(read(0, id).completed, 4);
  assert.equal(read(0, id).count, 78498);
  assert.deepEqual(read(0, id), read(1, id));
});

test("verify only supplied bytes, report mismatches and reject paths, oversized or invalid data", async t => {
  const { nodes, wave, read } = await devices(t);
  const text = Buffer.from("this text belongs to the selected manifest only");
  const good = { name: "docs/readme.md", data: text.toString("base64"), sha256: createHash("sha256").update(text).digest("hex") };
  const verify = files => nodes[0].start({ kind: "verify", files });
  for (const extra of [{ name: "../other" }, { name: "C:\\other" }, { data: "?" }, { data: Buffer.alloc(1048577).toString("base64") }]) {
    await assert.rejects(verify([{ ...good, ...extra }]));
  }
  await assert.rejects(nodes[0].start({ kind: "shell" }));
  await assert.rejects(nodes[0].start({ command: "anything" }));
  const { id } = await verify([good, { ...good, name: "changed", data: "" }]);
  await wave();
  const result = read(0, id);
  assert.deepEqual(result.byDevice, { 0: 1, 1: 1 });
  assert.deepEqual(result.files.map(f => f.ok), [true, false]);
  assert.equal(result.verified, false);
  assert.deepEqual(result, read(1, id));
  assert.ok(!JSON.stringify(nodes[1].status()).includes(good.data));
});

test("the default failover button checks 100 million, and mismatching checkpoints stop both devices", async t => {
  const { nodes, wave, read, urls, messages } = await devices(t);
  const { id } = await nodes[0].start();
  for (let i = 0; i < 12; i++) await wave();
  assert.equal(read(0, id).count, 5761455);
  assert.deepEqual(read(1, id).byDevice, { 0: 24, 1: 48 });
  const previous = messages.findLast(body => body.id === id && body.parts[0]);
  previous.parts[0][1]--;
  const response = await fetch(urls[1] + "/jobs/sync", { method: "POST", body: JSON.stringify(previous) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).conflict, true);
  await wave();
  for (const device of [0, 1]) {
    assert.equal(read(device, id).state, "conflict");
    assert.equal(read(device, id).verified, undefined);
  }
});

test("a locally finished job is marked unreplicated until the peer actually accepts it", async t => {
  const { nodes, wave, read, disconnect, advance } = await devices(t, [1, 1]);
  disconnect(true);
  const { id, replicated } = await nodes[0].start({ limit: 1_000_000 });
  assert.equal(replicated, false);
  advance(5001);
  for (let i = 0; i < 4; i++) await wave();
  assert.equal(read(0, id).state, "done");
  assert.equal(read(0, id).replicated, false);
  assert.equal(read(1, id), undefined);
  disconnect(false);
  await wave();
  assert.deepEqual(read(0, id), read(1, id));
  assert.equal(read(0, id).replicated, true);
});
