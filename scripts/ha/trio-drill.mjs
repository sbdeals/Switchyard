// One stable client, two desktop applications and an independent synchronous
// copy on Linux. This is a destructive drill for NEW, isolated resources only.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { trialIO } from "./trio-io.mjs";
import { createTrio } from "./pg-trio.mjs";
import { createWeb } from "./web-trio.mjs";
import { createModels } from "./model-trio.mjs";
import { openRoute } from "./trio-route.mjs";

const desktops = ["mac", "windows"];
const all = [...desktops, "linux"];
const peer = host => {
  assert(desktops.includes(host));
  return desktops.find(other => host !== other);
};
const digest = rows => createHash("sha256").update(JSON.stringify(rows)).digest("hex");

// Watch the actual container state. An HTTP error, loss of SSH or a missing
// container alone must never authorize a second PostgreSQL writer.
export function supervisor(pg, web) {
  let active = null, busy = false;
  const current = () => active;
  async function enable(host) {
    assert(!active && !busy);
    await web.check(host);
    await pg.arm(host);
    active = host;
  }
  async function poll() {
    if (!active || busy) return false;
    const old = active, candidate = peer(old);
    busy = true;
    try {
      if (!await pg.fenced(old)) return false;
      active = null;
      const promoted = await pg.promote(candidate);
      assert.equal(promoted.recovery, false);
      await pg.follow("linux", candidate);
      const state = await pg.ready(candidate, ["linux"]);
      assert.equal(state.synchronousCommit, "remote_apply");
      assert(await pg.fenced(old), "Former writer restarted during handoff.");
      await web.check(candidate);
      active = candidate;
      return state;
    } finally { busy = false; }
  }
  async function watch(signal) {
    for (;;) {
      await delay(250, undefined, { signal });
      const result = await poll();
      if (result) return result;
    }
  }
  return { current, enable, poll, watch, close: () => { active = null; } };
}

export async function exercise({ pg, web, models, withoutLinux, route = openRoute, record, signal }) {
  const monitor = supervisor(pg, web);
  const entries = [], rounds = [];
  let client, down;
  const checkpoint = async (phase, host, copies) => {
    signal?.throwIfAborted();
    const view = await client.list();
    assert.equal(view.host, host);
    assert.deepEqual(view.rows, entries);
    for (const copy of copies) {
      assert.deepEqual(await pg.rows(copy), entries, "Mismatched PostgreSQL rows on " + copy);
      if (copy !== "linux") assert.deepEqual(await web.list(copy), entries);
    }
    const proof = { phase, host, copies, count: entries.length, sha256: digest(entries) };
    record("matched", proof);
    return proof;
  };
  async function write(host, phase, count) {
    for (let n = 0; n < count; n++) {
      signal?.throwIfAborted();
      const row = { id: randomUUID(), note: [host, phase, entries.length].join("-") };
      const result = await client.insert(row);
      assert.equal(result.host, host);
      entries.push(row);
      entries.sort((a, b) => a.id < b.id ? -1 : 1);
      record("acknowledged", { host, phase, id: row.id, count: entries.length });
    }
  }
  try {
    for (const host of desktops) record("model", await models.check(host, "peer"));
    record("initializing", { primary: desktops[0] });
    await pg.primary(desktops[0]);
    for (const replica of [desktops[1], "linux"]) {
      signal?.throwIfAborted();
      await pg.standby(replica, desktops[0]);
      record("seeded", { replica });
    }
    await pg.ready(desktops[0], [desktops[1], "linux"]);
    for (const host of desktops) await web.start(host);
    client = await route(web, monitor.current);
    for (const host of desktops) {
      const survivor = peer(host);
      await monitor.enable(host);
      await write(host, "before", 2);
      const before = await checkpoint("before", host, all);
      const initial = await pg.arm(host);
      record("armed", { host, timeline: initial.timeline, replicas: initial.replicas });
      const stopWatch = new AbortController();
      const watching = monitor.watch(AbortSignal.any([signal, stopWatch.signal, AbortSignal.timeout(120000)]));
      watching.catch(() => {});
      let started, state;
      try {
        down = host;
        await models.stop(host);
        await web.kill(host);
        started = Date.now();
        await pg.kill(host);
        record("stopped", { host });
        state = await watching;
      } finally {
        stopWatch.abort();
        await watching.catch(() => {});
      }
      assert.equal(monitor.current(), survivor);
      assert(state.timeline > initial.timeline);
      assert.equal(state.systemId, initial.systemId);
      const promotedMs = Date.now() - started;
      record("promoted", { survivor, timeline: state.timeline, promotedMs, replicas: state.replicas });
      await write(survivor, "during", 1);
      const writeMs = Date.now() - started;
      await write(survivor, "during", 3);
      const model = await models.check(survivor, "local");
      record("model", model);
      const during = await checkpoint("during", survivor, [survivor, "linux"]);
      assert(await pg.fenced(host));
      // Never boot the stale volume. Rebuild the stopped desktop from the
      // new timeline, then require both standbys before the next failure.
      await web.remove(host);
      await pg.remove(host);
      await pg.standby(host, survivor);
      await pg.ready(survivor, [host, "linux"]);
      await web.start(host);
      record("model", await models.restore(host));
      down = undefined;
      await write(survivor, "rejoined", 1);
      const after = await checkpoint("rejoined", survivor, all);
      rounds.push({ stopped: host, survivor, before, during, after, model, promotedMs, writeMs,
        timeline: state.timeline });
      monitor.close();
    }
    const [writer, standby] = desktops;
    await monitor.enable(writer);
    await withoutLinux(async () => {
      const limit = Date.now() + 30000;
      while ((await pg.metadata(writer)).replicas.some(replica => replica.application === "syha_linux")) {
        assert(Date.now() < limit, "The Linux standby is still connected.");
        await delay(300, undefined, { signal });
      }
      await assert.rejects(client.insert({ id: randomUUID(), note: "must-not-commit" }), { status: 503 });
      record("blocked", { host: writer, reason: "Linux replica disconnected", status: 503 });
    });
    await pg.ready(writer, [standby, "linux"]);
    await checkpoint("reconnected", writer, all);
    await write(writer, "restored", 1);
    await checkpoint("final", writer, all);
    return { rounds, count: entries.length, sha256: digest(entries), blocked: 503 };
  } finally {
    monitor.close();
    try { if (down) await models.restore(down); }
    finally { await client?.close(); }
  }
}

export async function run(profile, record, signal) {
  const id = randomBytes(6).toString("hex");
  const io = trialIO(profile, id);
  const pg = createTrio(io, id), web = createWeb(io, id, pg), models = createModels(io);
  record("starting", { id });
  let connected = false, result;
  const errors = [];
  const attempt = async work => { try { await work(); } catch (error) { errors.push(error); } };
  await attempt(async () => {
    await io.connect();
    connected = true;
    result = await exercise({ pg, web, models, withoutLinux: io.withoutLinux, record, signal });
  });
  if (connected) {
    for (const host of desktops) await attempt(() => web.remove(host));
    for (const host of all) await attempt(() => pg.remove(host));
  }
  await attempt(() => io.close());
  if (errors.length) throw new AggregateError(errors, "Trial or cleanup failed for " + id);
  record("verified", { id, ...result });
}

if (import.meta.main) {
  const [profile, ...extra] = process.argv.slice(2);
  assert(profile && !extra.length && lstatSync(profile).isFile() && lstatSync(profile).size < 16384,
    "Specify a private external SSH profile.");
  const cancel = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"]) process.once(name, () => cancel.abort());
  await run(JSON.parse(readFileSync(profile, "utf8")), (event, data) =>
    console.log(JSON.stringify({ at: new Date().toISOString(), event, ...data })), cancel.signal);
}
