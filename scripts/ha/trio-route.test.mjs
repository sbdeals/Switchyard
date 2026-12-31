import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { openRoute } from "./trio-route.mjs";

const row = { id: "331dca35-40f0-4765-a13c-55e2019897a1", note: "known note" };
async function fixture(t) {
  const state = { writer: "windows", status: 200, body: "true", probes: [], checks: [], reads: [], writes: [] };
  const server = createServer((req, res) => {
    assert.equal(req.method, "GET");
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.url, "/rpc/writer_ready");
    state.onProbe?.();
    res.writeHead(state.status, { location: "/never-follow" }).end(state.body);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const route = await openRoute({
    async check(host) { state.checks.push(host); state.onCheck?.(); return !state.down; },
    port(host) { state.probes.push(host); return server.address().port; },
    async list(host) { state.reads.push(host); state.onList?.(); return [row]; },
    async insert(host, value) {
      state.writes.push({ host, value });
      if (state.lost) throw Error("private failure detail");
      return true;
    },
  }, () => state.writer);
  t.after(async () => {
    await route.close();
    server.close();
    server.closeAllConnections();
  });
  return { route, state };
}

test("one protected loopback URL serves both approved writers across a closed handoff", async t => {
  const { route, state } = await fixture(t);
  const url = route.url;
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/entries$/);
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { authorization: "Bearer wrong" } })).status, 401);
  assert.equal((await fetch(url, { headers: { origin: "null" } })).status, 403);
  assert.deepEqual(state.checks, []);
  for (const host of ["windows", "mac"]) {
    state.writer = host;
    assert.deepEqual(await route.insert(row), { host });
    assert.deepEqual(await route.list(), { host, rows: [row] });
    assert.equal(route.url, url);
    state.writer = null;
    await assert.rejects(route.list(), { status: 503 });
    await assert.rejects(route.insert(row), { status: 503 });
  }
  assert.deepEqual(state.checks, ["windows", "windows", "mac", "mac"]);
  assert.deepEqual(state.probes, ["windows", "mac"]);
  assert.deepEqual(state.writes, ["windows", "mac"].map(host => ({ host, value: row })));
  await route.close();
  await assert.rejects(route.list(), /closed/);
});

test("approval changes during health, readiness and reads close the gate", async t => {
  const { route, state } = await fixture(t);
  state.down = true;
  await assert.rejects(route.list(), { status: 503 });
  state.down = false;
  state.onCheck = () => { state.writer = null; };
  await assert.rejects(route.insert(row), { status: 503 });
  assert.deepEqual(state.probes, []);
  state.writer = "windows";
  state.onCheck = null;
  state.onProbe = () => { state.writer = "mac"; };
  await assert.rejects(route.insert(row), { status: 503 });
  state.onList = () => { state.writer = null; };
  await assert.rejects(route.list(), { status: 503 });
  assert.deepEqual(state.reads, ["mac"]);
  assert.deepEqual(state.writes, []);
});

test("readiness requires HTTP 200 and literal true, with no redirect or ambiguous write replay", async t => {
  const { route, state } = await fixture(t);
  for (const [status, body] of [[200, "false"], [200, '"true"'], [200, "1"], [307, "true"], [503, "true"]]) {
    Object.assign(state, { status, body });
    await assert.rejects(route.insert(row), { status: 503 });
  }
  assert.deepEqual(state.writes, []);
  Object.assign(state, { status: 200, body: "true\n", lost: true });
  await assert.rejects(route.insert(row), { status: 502, message: "Trial route returned 502." });
  assert.deepEqual(state.writes, [{ host: "windows", value: row }]);
});
