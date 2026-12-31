// Synthetic data only. The third voter is manually staged for mesh mode.
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { argsFor, names, release, url, voters } from "./raft-voters.mjs";

const print = data => console.log(JSON.stringify(data));
const base64 = string => Buffer.from(string).toString("base64");
const read64 = string => Buffer.from(string, "base64").toString();
const hash = rows => createHash("sha256").update(JSON.stringify(rows)).digest("hex");

// Direct HTTP to fixed loopback endpoints. Never follow an advertised address.
function call(name, method, body = {}, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const req = request(url(name, true) + "/v3/" + method, {
      method: "POST", agent: false, signal: AbortSignal.timeout(timeout),
      headers: { "content-type": "application/json" },
    }, res => {
      let text = "";
      res.on("data", chunk => {
        text += chunk;
        if (text.length > 256000) res.destroy(Error("Oversized response"));
      });
      res.on("error", reject);
      res.on("end", () => {
        try {
          const response = JSON.parse(text);
          if (res.statusCode !== 200 || response.error) {
            reject(Object.assign(Error("etcd request failed"), { status: res.statusCode, details: response.error ?? response.message }));
          } else resolve(response);
        } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

async function eventually(check, description, timeout = 45000, signal) {
  const end = Date.now() + timeout;
  let failure;
  do {
    signal?.throwIfAborted();
    try { return await check(); }
    catch (e) { failure = e; }
    await wait(150);
  } while (Date.now() < end);
  throw Error("Timed out: " + description, { cause: failure });
}

function transaction(key, value) {
  return {
    compare: [{ key, target: "VERSION", result: "EQUAL", version: "0" }],
    success: [{ request_put: { key, value } }], failure: [{ request_range: { key } }],
  };
}

export async function drill({ mode, stage, mac, token, signal }) {
  assert(["local", "local-two", "mesh", "mesh-two"].includes(mode));
  const local = mode === "local" || mode === "local-two";
  const absent = mode.endsWith("-two");
  const participants = absent ? names.slice(0, 2) : names;
  signal?.throwIfAborted();
  const members = voters({ stage, mac, token, local });
  const until = (check, description, timeout) => eventually(check, description, timeout, signal);
  const expected = [], rounds = [];
  const prefix = token + "/";
  let cluster, ids;
  const stat = name => call(name, "maintenance/status", {}, 1200);
  async function elected(online, target) {
    return until(async () => {
      const statuses = await Promise.all(online.map(stat));
      const first = statuses[0];
      const leader = online.find((_, i) => statuses[i].header.member_id === first.leader);
      assert(leader && (!target || leader === target), "No agreed leader");
      for (const [i, status] of statuses.entries()) {
        assert.equal(status.version, release.slice(1));
        assert.equal(status.header.cluster_id, cluster ?? first.header.cluster_id);
        if (ids) assert.equal(status.header.member_id, ids[online[i]]);
        assert.equal(status.leader, first.leader);
        assert.equal(status.raftTerm, first.raftTerm);
      }
      return { leader, term: first.raftTerm, statuses };
    }, "leader election on " + online.join(","));
  }
  async function initialize() {
    const { statuses } = await elected(participants);
    cluster = statuses[0].header.cluster_id;
    ids = Object.fromEntries(participants.map((name, i) => [name, statuses[i].header.member_id]));
    await until(async () => {
      const result = await call("windows", "cluster/member/list");
      assert.equal(result.header.cluster_id, cluster);
      assert.equal(result.members.length, 3);
      for (const name of names) {
        const voter = result.members.find(v => v.peerURLs?.[0] === url(name));
        assert(voter && !voter.isLearner);
        assert.deepEqual(voter.peerURLs, [url(name)]);
        if (participants.includes(name)) {
          assert.equal(voter.ID, ids[name]);
          assert.equal(voter.name, name);
          assert.deepEqual(voter.clientURLs, [url(name, true)]);
        } else {
          // Static bootstrapping can include the configured peer name before
          // that machine has ever published a client URL.
          assert((!voter.name || voter.name === name) && !voter.clientURLs?.length, "Unexpected third voter");
        }
      }
    }, "three configured voters");
    print({ event: "joined", cluster, ids });
  }
  function verifyHeader(name, response) {
    assert.equal(response.header.cluster_id, cluster);
    assert.equal(response.header.member_id, ids[name]);
  }
  async function write(name, label) {
    signal?.throwIfAborted();
    const key = prefix + String(expected.length).padStart(4, "0");
    const value = label + ":" + randomBytes(12).toString("hex");
    const body = transaction(base64(key), base64(value));
    const out = await call(name, "kv/txn", body, 12000);
    verifyHeader(name, out);
    assert.equal(out.succeeded, true);
    expected.push([key, value]);
    // Replay the same operation once. It must read the original single version.
    const replay = await call(name, "kv/txn", body, 12000);
    verifyHeader(name, replay);
    assert(!replay.succeeded);
    const row = replay.responses[0].response_range.kvs[0];
    assert.equal(row.value, base64(value));
    assert.equal(row.version, "1");
    assert.equal(row.create_revision, out.header.revision);
  }
  async function compare(online) {
    return until(async () => {
      const views = await Promise.all(online.map(async name => {
        const query = { key: base64(prefix), range_end: base64(token + "0") };
        // First make a linearizable read, then inspect this member's local copy.
        for (const serializable of [false, true]) {
          const result = await call(name, "kv/range", { ...query, serializable });
          verifyHeader(name, result);
          assert(!result.more);
          const rows = (result.kvs ?? []).map(row => {
            assert.equal(row.version, "1");
            assert.equal(row.create_revision, row.mod_revision);
            return [read64(row.key), read64(row.value)];
          });
          assert.deepEqual(rows, expected);
        }
        return name;
      }));
      return { voters: views, count: expected.length, sha256: hash(expected) };
    }, "exactly-once acknowledged records on " + online.join(","));
  }
  async function round(target) {
    signal?.throwIfAborted();
    const current = await elected(participants);
    if (current.leader !== target) {
      await call(current.leader, "maintenance/transfer-leadership", { targetID: ids[target] }, 12000);
    }
    await elected(participants, target);
    await write(target, "before-" + target);
    const before = await compare(participants);
    const { term } = await elected(participants, target);
    print({ event: "stopping-leader", target, term, before });
    const start = Date.now();
    await members.stop(target);
    await assert.rejects(stat(target), "Stopped voter still answered");
    const live = participants.filter(n => n !== target);
    let during;
    if (absent) {
      const survivor = live[0];
      await until(async () => {
        const result = await stat(survivor);
        verifyHeader(survivor, result);
        assert(!result.leader || result.leader === "0");
      }, "survivor loses quorum", 18000);
      let refusal, status;
      try {
        await call(survivor, "kv/txn", transaction(base64(prefix + "forbidden"), base64("no-quorum")), 20000);
      } catch (error) {
        assert([408, 500, 503, 504].includes(error.status) && /timed out|no leader|leader changed|deadline exceeded/i.test(error.details),
          "No definite server-side refusal received " + JSON.stringify([error.status, error.details, error.message]));
        refusal = error.details;
        status = error.status;
      }
      assert(refusal, "Minority write unexpectedly acknowledged");
      during = { survivor, status, refusal, elapsedMs: Date.now() - start };
    } else {
      const winner = await elected(live);
      assert(BigInt(winner.term) > BigInt(term));
      const electedMs = Date.now() - start;
      await compare(live);
      await write(winner.leader, "during-" + target);
      const writeMs = Date.now() - start;
      await write(live.find(n => n !== winner.leader), "via-follower-" + target);
      during = { leader: winner.leader, term: winner.term, electedMs, writeMs, ...await compare(live) };
    }
    print({ event: "leader-offline", target, during });
    signal?.throwIfAborted();
    await members.start(target);
    await elected(participants);
    await compare(participants);
    await write(target, "rejoined-" + target);
    const after = await compare(participants);
    rounds.push({ stopped: target, term, before, during, after });
    print({ event: "rejoined", target, after });
  }
  const onStop = () => { void members.close().finally(() => process.exit(130)); };
  // A mesh supervisor owns signal handling until its SSH forwards also close.
  if (!signal) {
    process.once("SIGINT", onStop);
    process.once("SIGTERM", onStop);
  }
  try {
    print({ event: "starting", mode, release, run: members.run, token, participants });
    for (const name of participants) if (local || name !== "vps") {
      signal?.throwIfAborted();
      await members.start(name);
    }
    await initialize();
    await compare(participants);
    for (const target of ["windows", "mac"]) await round(target);
  } finally {
    process.off("SIGINT", onStop);
    process.off("SIGTERM", onStop);
    await members.close();
  }
  signal?.throwIfAborted();
  const report = { event: "verified", release, mode, token, cluster, ids, rounds, count: expected.length, sha256: hash(expected) };
  writeFileSync(join(members.run, "verified.json"), JSON.stringify({ ...report, expected }, null, 2) + "\n",
    { mode: 0o600, flag: "wx", flush: true });
  return report;
}

if (import.meta.main) {
  const [mode, stage, mac, supplied] = process.argv.slice(2);
  if (mode === "linux") {
    console.log("./etcd " + argsFor("vps", stage).join(" "));
  } else {
    assert(["local", "local-two", "mesh", "mesh-two"].includes(mode), "Specify local, local-two, mesh, mesh-two or linux");
    if (mode.startsWith("mesh")) assert(supplied, "Supply a fresh trial token");
    const token = supplied ?? "sy-ha-" + randomBytes(8).toString("hex");
    print(await drill({ mode, stage, mac, token }));
  }
}
