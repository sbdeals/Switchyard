import assert from "node:assert/strict";
import test from "node:test";

import { ensureDesktopSwarm, UserError } from "../dist/lib.js";

const ok = (stdout) => ({ code: 0, stdout, stderr: "" });
const fail = (stderr) => ({ code: 1, stdout: "", stderr });
const status = (state, control = false, error = "", id = "desktop") => ok(JSON.stringify([id, state, control, error]) + "\r\n");
const inactive = status("inactive");
const worker = status("active");
const manager = status("active", true);
const nodes = ok("node-1\r\n");
const network = ok("overlay swarm true\r\n");
const missing = fail("Error response from daemon: network dokploy-network not found");

// No shell or Docker executable. Every unexpected call, including a mutation, fails the test.
function fixture(replies) {
  const calls = [], logs = [];
  const run = async (args, { timeout }) => {
    assert.ok(timeout > 0 && timeout <= 10_000);
    const cmd = args[0] === "info" ? "info" : args.slice(0, 2).join(" ");
    calls.push(args.join(" "));
    assert.ok(Object.hasOwn(replies, cmd), "unexpected: " + cmd);
    const answer = replies[cmd];
    if (!Array.isArray(answer)) return answer;
    assert.ok(answer.length, "extra call: " + cmd);
    return answer.shift();
  };
  const start = (options = {}) => ensureDesktopSwarm((line) => logs.push(line), { ...options, run, wait: async () => {} });
  return { calls, logs, start };
}

test("expired Swarm TLS certificate stops preflight and provisioning without init, network calls or sensitive output", async () => {
  const error = "error while loading TLS certificate [private details]: x509: certificate has expired or is not yet valid";
  for (const preflight of [true, false]) {
    const f = fixture({ info: status("error", false, error) });
    await assert.rejects(f.start({ preflight }), (e) => {
      assert.ok(e instanceof UserError);
      assert.match(e.message, /certificate has expired.*date, time.*back up.*recover.*manager/i);
      assert.doesNotMatch(e.message + f.logs.join(" "), /private details/);
      return true;
    });
    assert.equal(f.calls.length, 1);
  }
});

for (const [name, info, reason] of [
  ["active worker", worker, /worker/],
  ["locked manager", status("locked"), /locked/],
  ["errored Swarm", status("error", false, "startup failed"), /Swarm error/],
  ["pending node", status("pending"), /manager/],
  ["malformed response", ok("active"), /incomplete/],
  ["missing control flag", ok('["desktop","inactive",null,""]'), /incomplete/],
  ["unavailable engine", fail("pipe closed"), /not responding/],
]) {
  test(`${name} cannot initialize Swarm or access the network`, async () => {
    const f = fixture({ info });
    await assert.rejects(f.start(), reason);
    assert.ok(f.calls.length <= 30);
  });
}

test("read-only preflight and provisioning stay on the original engine and never re-init an existing swarm", async () => {
  const f = fixture({ info: [manager, inactive, status("inactive", false, "", "another")], "node ls": [nodes] });
  const swarm = await f.start({ preflight: true });
  assert.deepEqual(swarm, { engineId: "desktop", inactive: false });
  await assert.rejects(f.start({ swarm }), /engine changed.*context show/);
});

test("a fresh WSL install rechecks identity on address fallback and waits for manager reads after init", async () => {
  const f = fixture({
    info: [inactive, inactive, inactive, status("pending"), worker, manager, manager],
    "swarm init": [fail("multiple addresses: use --advertise-addr"), ok("[private details]")],
    "node ls": [fail("no leader"), nodes],
    "network inspect": [missing],
    "network create": [ok("network-id")],
  });
  const swarm = await f.start({ preflight: true });
  assert.equal(swarm.inactive, true);
  assert.equal(f.calls.length, 1);
  await f.start({ swarm });
  assert.deepEqual(f.calls.filter((cmd) => !cmd.startsWith("info")), [
    "swarm init", "swarm init --advertise-addr 127.0.0.1", "node ls --quiet", "node ls --quiet",
    "network inspect dokploy-network --format {{.Driver}} {{.Scope}} {{.Attachable}}",
    "network create --driver overlay --attachable dokploy-network",
  ]);
  assert.doesNotMatch(f.logs.join(" "), /private details/);
});

test("'already part of a swarm' never counts as manager readiness", async () => {
  const f = fixture({
    info: [inactive, ...Array(29).fill(worker)],
    "swarm init": [fail("This node is already part of a swarm.")],
  });
  await assert.rejects(f.start(), /worker/);
});

test("a concurrent init can recover once the same engine becomes a manager", async () => {
  const f = fixture({
    info: [inactive, status("pending"), manager],
    "swarm init": [fail("This node is already part of a swarm.")],
    "node ls": [nodes],
    "network inspect": [fail("Error: No such network: dokploy-network")],
    "network create": [ok("id")],
  });
  await f.start();
  assert.ok(f.calls.at(-1).startsWith("network create"));
});

test("a worker response after a manager read never permits another write without rechecking", async () => {
  const f = fixture({
    info: [manager, ...Array(29).fill(worker)],
    "node ls": [nodes],
    "network inspect": [missing],
    "network create": [fail("This node is not a swarm manager. Worker nodes can't be used to view or modify cluster state.")],
  });
  await assert.rejects(f.start(), /worker/);
});

test("an apparent manager with no quorum cannot touch the network", async () => {
  const f = fixture({ info: manager, "node ls": fail("context deadline exceeded") });
  await assert.rejects(f.start(), /quorum/);
});

test("Docker restart, failed inspection, lost manager during create and concurrent creation each require a fresh check", async () => {
  const f = fixture({
    info: [fail("daemon restarting"), manager, manager, manager, manager],
    "node ls": nodes,
    "network inspect": [fail("daemon restarting"), missing, missing, network],
    "network create": [fail("This node is not a swarm manager"), fail("network already exists")],
  });
  await f.start();
  assert.equal(f.calls.filter((cmd) => cmd === "node ls --quiet").length, 4);
  assert.equal(f.calls.filter((cmd) => cmd.startsWith("network create")).length, 2);
});

test("denied inspection and incompatible networks never trigger creation", async () => {
  for (const reply of [fail("permission denied"), ok("bridge local false")]) {
    const f = fixture({ info: manager, "node ls": nodes, "network inspect": reply });
    await assert.rejects(f.start(), /dokploy-network/);
  }
});
