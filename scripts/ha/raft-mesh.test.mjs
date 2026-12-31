import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { openSSH, plan, runMesh, sockets, validateProfile } from "./raft-mesh.mjs";

// The SSH and drill adapters below are local fixtures only. No keys are read.
const token = "sy-ha-aaaaaaaa";
const profile = () => ({
  windows: { stage: "C:/Temp/switchyard-raft-" + "1".repeat(32), key: "C:/Temp/win key", knownHosts: "C:/Temp/win pinned" },
  mac: { stage: "/tmp/switchyard-raft.abcdefgh", key: "/tmp/mac key", knownHosts: "/tmp/mac pinned" },
  linux: { stage: "/tmp/switchyard-raft.efgh1234", user: "temporary", host: "host.invalid" },
  macAlias: "macmini",
});

test("each desktop uses only its own pinned files and loopback forwards", () => {
  const { links, probes } = plan(profile(), token);
  assert.deepEqual(links.map(l => l.id), ["windows-mac", "mac-linux", "windows-linux"]);
  // Collect every forwarding flag, including the nested Mac SSH command.
  // Compare full bindings so an extra non-loopback destination also fails.
  const forwards = [...links, ...probes].map(({ args }) => {
    const flags = args.flatMap((arg, i) => ["-L", "-R", "-D"].includes(arg) ? [[arg, args[i + 1]]] : []);
    const command = args.at(-1);
    if (command.startsWith("exec ")) {
      for (const [, flag, binding] of command.matchAll(/'(-[LRD])' '([^']+)'/g)) flags.push([flag, binding]);
    }
    return flags;
  });
  const local = port => ["-L", "127.0.0.1:" + port + ":127.0.0.1:" + port];
  const remote = port => ["-R", "127.0.0.1:" + port + ":127.0.0.1:" + port];
  assert.deepEqual(forwards, [
    [local(49702), local(49712), remote(49701)],
    [local(49703), remote(49702)],
    [local(49703), local(49713), remote(49701)],
    [], [],
  ]);
  for (const spec of [...links, ...probes]) {
    assert(spec.args.includes("StrictHostKeyChecking=yes"));
    assert(spec.args.includes("ForwardAgent=no"));
    assert(spec.args.includes("GatewayPorts=no"));
  }
  const nested = links[1].args.at(-1), direct = links[2].args.join(" ");
  assert(nested.includes('/tmp/mac key') && nested.includes('/tmp/mac pinned') && !nested.includes('C:/Temp'));
  assert(direct.includes('C:/Temp/win key') && direct.includes('C:/Temp/win pinned') && !direct.includes('/tmp/mac '));
  for (const spec of [nested, direct]) {
    for (const setting of ["IdentityAgent=none", "IdentitiesOnly=yes", "GlobalKnownHostsFile=none", "UpdateHostKeys=no"]) assert(spec.includes(setting));
  }
  assert(direct.indexOf("sha256sum") < direct.indexOf("../etcd --name=vps"));
  assert(direct.includes("cmp - etcd") && direct.includes("trap stop EXIT"));
});

test("reject untrusted inputs before constructing SSH commands; other services can omit stages", () => {
  for (const patch of [{ host: "-oProxyCommand" }, { user: "bob;pwd" }, { port: 70000 }, { stage: "/tmp/other" }]) {
    const config = profile();
    Object.assign(config.linux, patch);
    assert.throws(() => plan(config, token));
  }
  const config = profile();
  for (const side of [config.windows, config.mac, config.linux]) delete side.stage;
  assert.equal(validateProfile(config, false), config);
  assert.throws(() => validateProfile(config));
  config.mac.key = "/tmp/../root";
  assert.throws(() => validateProfile(config, false));
  assert.throws(() => sockets("linux", ["22;echo"], true));
});

function fixture({ fail, disconnect, postflight } = {}) {
  const log = [], tunnels = new Map();
  let checks = 0;
  const checkLocal = async () => { if (++checks === 2 && postflight) throw Error("occupied"); };
  function open({ id }, marker) {
    const probe = marker.startsWith("CLEAR-");
    const { promise, resolve } = Promise.withResolvers();
    log.push("open " + id);
    if (!probe) tunnels.set(id, resolve);
    return {
      ready: fail === id ? Promise.reject(Error("startup failed")) : Promise.resolve(),
      done: promise,
      async close() { log.push("close " + id); resolve(true); },
    };
  }
  async function run(options) {
    log.push("drill");
    assert.equal(options.mode, "mesh");
    if (disconnect) {
      tunnels.get("mac-linux")(false);
      await Promise.resolve();
      options.signal.throwIfAborted();
    }
    if (fail === "drill") throw Error("drill failed");
    return { count: 8 };
  }
  return { log, options: { open, checkLocal, run, token } };
}

test("successful and failed drills close the owned voters and tunnels in reverse order", async () => {
  for (const scenario of [{}, { fail: "drill" }, { disconnect: true }, { postflight: true }, { fail: "windows-linux" }]) {
    const { log, options } = fixture(scenario);
    const job = runMesh(profile(), options);
    if (Object.keys(scenario).length) await assert.rejects(job);
    else assert.equal((await job).count, 8);
    assert.deepEqual(log.filter(s => s.startsWith("close ") && s.includes("-")),
      ["close windows-linux", "close mac-linux", "close windows-mac"]);
    assert.equal(log.filter(s => s === "open linux").length, 2);
    assert.equal(log.filter(s => s === "open mac").length, 2);
    assert.equal(log.includes("drill"), scenario.fail !== "windows-linux");
  }
});

test("the real stdin lifecycle waits for readiness and explicit close, and detects early exit", async () => {
  function fixtureChild(program) {
    return openSSH({ id: "fixture", args: [] }, "READY", (_file, _args, options) =>
      spawn(process.execPath, ["-e", program], options));
  }
  const good = fixtureChild('process.stdout.write("READY\\n"); process.stdin.once("data", b => process.exit(b.toString() === "stop\\n" ? 0 : 1))');
  await good.ready;
  await good.close();
  const lost = fixtureChild("process.exit(1)");
  await assert.rejects(lost.ready);
  await assert.rejects(lost.close());
});

const sh = process.platform === "win32" ? "C:/Program Files/Git/usr/bin/sh.exe" : "/bin/sh";
test("loopback checks reject widened remote binds and catch remaining listeners", { skip: !existsSync(sh) }, () => {
  for (const [os, bound, wildcard] of [
    ["mac", "tcp4 0 0 127.0.0.1.49701 *.* LISTEN", "tcp4 0 0 *.49701 *.* LISTEN"],
    ["linux", "1: 0100007F:C225 00000000:0000 0A", "1: 00000000:C225 00000000:0000 0A"],
  ]) {
    function testTable(table, present) {
      const [, ...checks] = sockets(os, [49701], present);
      return spawnSync(sh, ["-c", ['PATH=/usr/bin:/bin', 'table="$1"', ...checks].join("\n"), "fixture", table], { windowsHide: true }).status;
    }
    assert.equal(testTable(bound, true), 0);
    assert.notEqual(testTable(wildcard, true), 0);
    assert.notEqual(testTable(bound, false), 0);
    assert.equal(testTable("", false), 0);
  }
});

test("the generated commands parse as POSIX shell without executing", { skip: !existsSync(sh) }, () => {
  const { links, probes } = plan(profile(), token);
  for (const item of [...links, ...probes]) {
    const result = spawnSync(sh, ["-n", "-c", item.args.at(-1)], { windowsHide: true, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
});

test("Windows OpenSSH resolves only the explicitly specified identity and pins, even if missing",
  { skip: process.platform !== "win32" }, () => {
    const args = plan(profile(), token).links[2].args;
    // -G prints configuration and does not connect. -F none isolates user settings.
    const result = spawnSync(join(process.env.SystemRoot, "System32", "OpenSSH", "ssh.exe"),
      ["-G", ...args], { windowsHide: true, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.split(/\r?\n/).filter(l => l.startsWith("identityfile ")), ["identityfile C:/Temp/win key"]);
    assert.match(result.stdout, /userknownhostsfile C:\/Temp\/win pinned/);
  });
