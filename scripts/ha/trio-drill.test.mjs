import test from "node:test";
import assert from "node:assert/strict";
import { supervisor } from "./trio-drill.mjs";
import { forwardPlan } from "./trio-io.mjs";

const ready = { recovery: false, synchronousCommit: "remote_apply" };
function setup(overrides = {}) {
  const calls = [];
  let stopped = false;
  const pg = {
    async arm(host) { calls.push(["arm", host]); },
    async fenced() { return stopped; },
    async promote(host) { calls.push(["promote", host]); return ready; },
    async follow(...args) { calls.push(["follow", ...args]); },
    async ready(...args) { calls.push(["ready", ...args]); return ready; },
    ...overrides,
  };
  const web = { async check(host) { calls.push(["check", host]); return true; } };
  const monitor = supervisor(pg, web);
  return { monitor, calls, crash: () => { stopped = true; } };
}
for (const [from, to] of [["mac", "windows"], ["windows", "mac"]]) {
  test("independent crash of " + from + " causes one handoff after Linux follows", async () => {
    const { monitor, calls, crash } = setup();
    await monitor.enable(from);
    assert.equal(await monitor.poll(), false);
    assert.equal(monitor.current(), from);
    crash();
    const first = monitor.poll();
    assert.equal(await monitor.poll(), false);
    assert.equal(monitor.current(), null);
    await first;
    assert.equal(monitor.current(), to);
    assert.deepEqual(calls, [["check", from], ["arm", from], ["promote", to],
      ["follow", "linux", to], ["ready", to, ["linux"]], ["check", to]]);
  });
}

test("no promotion on unconfirmed death or a failed ownership check", async () => {
  const { monitor, calls } = setup({ async fenced() { throw Error("SSH disconnected"); } });
  await monitor.enable("mac");
  await assert.rejects(monitor.poll(), /disconnected/);
  assert.deepEqual(calls, [["check", "mac"], ["arm", "mac"]]);
});

test("keep the route closed on uncertain promotion, lost sync or an old writer restart", async () => {
  for (const fault of [
    { async promote() { throw Error("ambiguous result"); } },
    { async follow() { throw Error("replica unavailable"); } },
    { async ready() { return { synchronousCommit: "off" }; } },
    { fenced: (() => { let checks = 0; return () => ++checks === 1; })() },
  ]) {
    const { monitor, crash } = setup(fault);
    await monitor.enable("windows");
    crash();
    await assert.rejects(monitor.poll());
    assert.equal(monitor.current(), null);
    assert.equal(await monitor.poll(), false);
  }
});

test("each desktop sends WAL directly to Linux and uses its own pinned identity", () => {
  const config = { windows: { key: "D:/win/key", knownHosts: "D:/win/pin" },
    mac: { key: "/mac/key", knownHosts: "/mac/pin" },
    linux: { host: "vps.example", user: "tester" }, macAlias: "macmini" };
  const marker = "ready-112233445566";
  const [toMac, toLinux, nested] = forwardPlan(config, marker);
  assert(toMac.args.includes("127.0.0.1:49812:127.0.0.1:49812"));
  assert(toLinux.args.includes('IdentityFile="D:/win/key"'));
  assert(toLinux.args.includes("127.0.0.1:49801:127.0.0.1:49801"));
  assert.match(nested.args.at(-1), /'IdentityFile="\/mac\/key"'/);
  assert.match(nested.args.at(-1), /'127\.0\.0\.1:49802:127\.0\.0\.1:49802'/);
  assert(!nested.args.join(" ").includes("D:/win"));
  for (const link of [toMac, toLinux, nested]) {
    assert(link.args.includes("StrictHostKeyChecking=yes"));
    assert(link.args.includes("ForwardAgent=no"));
  }
  assert.throws(() => forwardPlan({ ...config, linux: { host: "-oBad", user: "tester" } }, marker));
});
