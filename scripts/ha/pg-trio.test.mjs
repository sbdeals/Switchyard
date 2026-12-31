import assert from "node:assert/strict";
import test from "node:test";
import { createTrio } from "./pg-trio.mjs";

// Model Docker metadata and SQL results without running Docker or touching hosts.
const runId = "d0188a03c1af";
const hosts = ["windows", "mac", "linux"];
const port = { windows: 49801, mac: 49802 };
function lab() {
  const nodes = Object.fromEntries(hosts.map(host => [host, {}]));
  const calls = [];
  let sequence = 0;
  const io = {
    docker(host, args, input = "", quiet = false) {
      calls.push({ host, args, input });
      const node = nodes[host], [kind, action] = args;
      const option = name => args[args.indexOf(name) + 1];
      const labels = () => Object.fromEntries(args.flatMap((a, i) =>
        a === "--label" ? [args[i + 1].split("=")] : []));
      if (action === "inspect") {
        if (!node[kind]) { assert.ok(quiet); return null; }
        const tags = JSON.stringify(node[kind]);
        return kind === "container" ?
          [tags, node.id, node.status, node.restart, node.exit, node.status === "running", node.started].join("|") : tags;
      }
      if (action === "create") { node[kind] = labels(); return args.at(-1); }
      if (action === "rm") { delete node[kind]; return ""; }
      if (action === "ls") return "";
      if (action === "stop" || action === "start") {
        assert.equal(host, "linux");
        assert.equal(args.at(-1), node.id);
        node.status = action === "start" ? "running" : "exited";
        return node.id;
      }
      if (action === "kill") {
        assert.ok(args.includes("--signal=SIGKILL"));
        assert.equal(args.at(-1), node.id);
        node.status = "exited";
        node.exit = 137;
        return node.id;
      }
      const config = text => {
        const sync = text.match(/synchronous_standby_names = '([^']+)'/);
        if (sync) node.sync = sync[1];
        const source = text.match(/primary_conninfo = 'host=\S+ port=(\d+)/);
        if (source) {
          node.source = hosts.find(h => port[h] === Number(source[1]));
          node.timeline = nodes[node.source].timeline;
          node.recovery = true;
        }
      };
      if (kind === "run") {
        assert.equal(option("--platform"), "linux/amd64");
        assert.equal(labels()["dev.switchyard.pg-trio"], runId);
        if (args.includes("--rm")) {
          if (option("--name").endsWith("-seed")) {
            assert.match(args.at(-1), /pg_verifybackup --exit-on-error/);
            assert.match(input, /^\*:\*:\*:syha_repl:[0-9a-f]{64}\n$/);
            config(args.at(-1));
          }
          return "";
        }
        assert.ok(args.includes("--restart=no"));
        node.container = labels();
        node.id = (++sequence).toString(16).padStart(64, "0");
        Object.assign(node, { status: "running", restart: "no", exit: 0, lsn: "0/100", started: "start-" + sequence });
        return node.id;
      }
      assert.equal(kind, "exec");
      assert.ok(args.includes(node.id));
      if (args.includes("sh")) { config(input); return ""; }
      if (input.includes("CREATE ROLE authenticator")) {
        node.recovery = false;
        node.timeline = 1;
        return "";
      }
      if (input.includes("SELECT 1;")) return "1";
      if (input.includes("SELECT pg_promote")) {
        node.recovery = false;
        node.timeline++;
        delete node.source;
        return "t";
      }
      if (input.includes("SELECT public.writer_ready()")) return "t";
      if (input.includes("json_agg(e ORDER BY id)")) return '[{"id":"first","note":"preserved"}]';
      assert.match(input, /pg_control_system/);
      const following = hosts.filter(h => nodes[h].status === "running" && nodes[h].source === host);
      return JSON.stringify({
        recovery: node.recovery, systemId: node.system ?? "9871234567890123456", lsn: node.lsn,
        timeline: node.timeline, synchronousCommit: "remote_apply", synchronousStandbyNames: node.sync,
        receiver: node.source ? "streaming" : null, receiverPort: port[node.source] ?? null,
        replicas: following.map(h => ({ application: "syha_" + h, state: "streaming",
          sync: node.sync.includes("syha_" + h) ? "sync" : "async", replay: nodes[h].lsn })),
      });
    },
  };
  return { nodes, calls, trio: createTrio(io, runId) };
}

async function boot(trio, leader, peer) {
  await trio.primary(leader);
  await trio.standby(peer, leader);
  await trio.standby("linux", leader);
  const ready = await trio.ready(leader, [peer, "linux"]);
  assert.equal(ready.synchronousStandbyNames, `FIRST 2 (syha_${peer},syha_linux)`);
  assert.equal(ready.synchronousCommit, "remote_apply");
}

test("third copy outage stops only the standby and restores it after a failed assertion", async () => {
  const { trio, nodes } = lab();
  await boot(trio, "mac", "windows");
  await trio.arm("mac");
  await assert.rejects(trio.withoutLinux(async () => {
    assert.equal(nodes.linux.status, "exited");
    assert.equal(nodes.mac.status, "running");
    assert.equal(nodes.windows.status, "running");
    throw Error("client failure");
  }), /client failure/);
  assert.equal(nodes.linux.status, "running");
  assert.equal(trio.disarm(), false);
  nodes.linux.recovery = false;
  await assert.rejects(trio.withoutLinux(() => assert.fail()), /standby/);
});

for (const leader of ["windows", "mac"]) {
  test(leader + " leads, hands off and returns after reseeding, with Linux following both timelines", async () => {
    const peer = leader === "windows" ? "mac" : "windows";
    const { trio, calls, nodes } = lab();
    await boot(trio, leader, peer);
    const original = trio.auth;
    for (const [old, next, timeline] of [[leader, peer, 2], [peer, leader, 3]]) {
      const observed = await trio.arm(old);
      assert.equal(observed.timeline, timeline - 1);
      assert.equal(observed.lsn, nodes[old].lsn);
      assert.equal(observed.recovery, false);
      assert.equal(await trio.fenced(old), false);
      if (timeline === 2) assert.equal(await trio.kill(old), true);
      else Object.assign(nodes[old], { status: "exited", exit: 137 }); // independent failure
      assert.equal(await trio.fenced(old), true);
      assert.equal((await trio.promote(next)).timeline, timeline);
      assert.equal(trio.disarm(old), false);
      await assert.rejects(trio.promote(old));
      assert.equal((await trio.follow("linux", next)).timeline, timeline);
      assert.equal((await trio.ready(next, ["linux"])).synchronousStandbyNames, "FIRST 1 (syha_linux)");
      await assert.rejects(trio.arm(next));
      await trio.remove(old);
      await trio.standby(old, next);
      const ready = await trio.ready(next, ["linux", old]);
      assert.equal(ready.synchronousStandbyNames, "FIRST 2 (syha_" + old + ",syha_linux)");
      assert.equal(ready.replicas.length, 2);
      assert.equal(original, trio.auth);
      assert.deepEqual(await trio.rows(old), [{ id: "first", note: "preserved" }]);
    }
    assert.equal(calls.filter(c => c.args[1] === "kill").length, 1);
    assert.equal(calls.filter(c => c.input.includes("CREATE ROLE authenticator")).length, 1);
    assert.equal(calls.filter(c => c.input.includes("SET SESSION AUTHORIZATION authenticator; SET ROLE web_anon;") &&
      c.input.includes("SELECT public.check_writes(); SELECT public.writer_ready();")).length, 5);
    const schema = calls.find(c => c.input.includes("CREATE ROLE authenticator")).input;
    assert.match(schema, /GRANT SELECT,INSERT ON public.entries TO web_anon/);
    assert.match(schema, /current_setting\('synchronous_commit'\) IS DISTINCT FROM 'remote_apply'/);
    assert.match(schema, /count\(DISTINCT application_name\)/);
    assert.match(schema, /PT503/);
    assert.match(trio.auth, /^[a-f0-9]{64}$/);
    assert.equal(JSON.stringify(trio).includes(trio.auth), false);
    assert.ok(schema.includes(trio.auth));
    const password = schema.match(/syha_repl LOGIN REPLICATION PASSWORD '([a-f0-9]+)'/)[1];
    for (const { host, args } of calls) {
      assert.ok(!args.join(" ").includes(trio.auth) && !args.join(" ").includes(password));
      if (args[0] !== "run" || !args.includes("-d")) continue;
      if (host === "linux") {
        assert.equal(args[args.indexOf("--network") + 1], "host");
        assert.ok(!args.includes("--publish") && args.includes("listen_addresses=127.0.0.1"));
      } else {
        assert.ok(args.includes(`127.0.0.1:${port[host]}:5432`));
        assert.ok(args.includes(trio.network(host)));
      }
    }
    for (const host of hosts) {
      await trio.remove(host);
      assert.ok(!nodes[host].container && !nodes[host].volume && !nodes[host].network);
    }
  });
}

test("refuses stale candidates, restarted writers, foreign resources and unsound replica sets", async () => {
  const { trio, nodes, calls } = lab();
  assert.throws(() => createTrio({}, "../production"));
  await assert.rejects(trio.primary("linux"));
  await boot(trio, "windows", "mac");
  await assert.rejects(trio.primary("mac"));
  await assert.rejects(trio.ready("windows", []));
  await assert.rejects(trio.ready("windows", ["linux", "linux"]));
  await assert.rejects(trio.promote("mac"));
  nodes.windows.restart = "always";
  await assert.rejects(trio.kill("windows"));
  nodes.windows.restart = "no";
  await trio.kill("windows");
  nodes.windows.status = "running";
  await assert.rejects(trio.promote("mac"));
  nodes.windows.status = "exited";
  nodes.mac.lsn = "0/FF";
  await assert.rejects(trio.promote("mac"));
  nodes.mac.system = "123";
  await assert.rejects(trio.metadata("mac"));
  assert.ok(!calls.some(call => call.input.includes("SELECT pg_promote")));
  nodes.windows.volume["dev.switchyard.pg-trio"] = "unrelated";
  await assert.rejects(trio.remove("windows"));
  assert.ok(!calls.some(call => call.args[1] === "rm"));
});

test("arming is read-only and does not depend on or block a later readiness check", async () => {
  const { trio, nodes, calls } = lab();
  await boot(trio, "windows", "mac");
  const first = calls.length;
  const report = await trio.arm("windows");
  assert.ok(calls.slice(first).every(c => c.args[1] === "inspect" || c.input.includes("pg_control_system")));
  report.timeline = 90;
  report.lsn = "F/FFFFFFFF";
  report.replicas.length = 0;
  await trio.ready("windows", ["linux", "mac"]);
  await assert.rejects(trio.promote("mac"));
  Object.assign(nodes.windows, { status: "exited", exit: 137 });
  const promoted = await trio.promote("mac");
  assert.equal(promoted.timeline, 2);
  assert.equal(calls.some(c => c.args[1] === "kill"), false);
});

test("independent failure needs an armed, unchanged writer, same timeline and sufficient replay", async () => {
  const { trio, nodes, calls } = lab();
  await boot(trio, "mac", "windows");
  const old = { ...nodes.mac };
  await trio.arm("mac");
  assert.equal(trio.disarm("windows"), false);
  assert.equal(trio.disarm("mac"), true);
  Object.assign(nodes.mac, { status: "exited", exit: 137 });
  await assert.rejects(trio.promote("windows"));
  Object.assign(nodes.mac, old);
  await trio.arm("mac");
  nodes.linux.status = "exited";
  await assert.rejects(trio.arm("mac"));
  nodes.linux.status = "running";
  Object.assign(nodes.mac, { status: "exited", exit: 137 });
  await assert.rejects(trio.promote("windows"));
  Object.assign(nodes.mac, old);
  await trio.arm("mac");
  for (const diff of [{ exit: 0 }, { restart: "always" }, { started: "restarted" }, { id: "f".repeat(64) }]) {
    Object.assign(nodes.mac, old, { status: "exited", exit: 137 }, diff);
    await assert.rejects(trio.promote("windows"));
  }
  Object.assign(nodes.mac, old, { status: "exited", exit: 137 });
  nodes.windows.timeline = 2;
  await assert.rejects(trio.promote("windows"));
  nodes.windows.timeline = 1;
  nodes.windows.lsn = "0/FF";
  await assert.rejects(trio.promote("windows"));
  assert.equal(calls.some(c => c.input.includes("SELECT pg_promote")), false);
  nodes.windows.lsn = "0/101";
  assert.equal((await trio.promote("windows")).timeline, 2);
});
