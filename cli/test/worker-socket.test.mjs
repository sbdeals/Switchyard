import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { localEngine } from "../dist/lib.js";

const colima = "/Users/Local User/.colima/default/docker.sock";

function isolatedDocker(t, available = true) {
  const home = mkdtempSync(join(tmpdir(), "switchyard-isolated-"));
  const ambient = {
    HOME: home, USERPROFILE: home, DOCKER_CONTEXT: "other", DOCKER_HOST: "tcp://other.invalid:2375",
    DOCKER_CONFIG: join(home, "private"), DOCKER_AUTH_CONFIG: "canary", HTTPS_PROXY: "canary",
    SWITCHYARD_TEAM_TOKEN: "canary", SWITCHYARD_SESSION_COOKIE: "canary",
  };
  for (const [key, value] of Object.entries(ambient)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const calls = [];
  t.mock.method(childProcess, "spawn", (cmd, args, { env }) => {
    calls.push({ cmd, args, env });
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough() });
    queueMicrotask(() => {
      child.stdout.end(args[0] === "context" ? "unix:///var/run/docker.sock\n" : "linux\n");
      child.emit("close", args[0] === "context" || available ? 0 : 1);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(home, { recursive: true, force: true });
  });
  return { calls, home };
}

test("an explicit preview socket bypasses context and credentials with an isolated HOME", async t => {
  const { calls, home } = isolatedDocker(t);
  for (const socket of [colima, "unix://" + colima, "npipe:////./pipe/dockerDesktopLinuxEngine"]) {
    const engine = await localEngine([], socket);
    try {
      assert.equal(calls.length, 1);
      const { cmd, args, env } = calls.pop();
      assert.equal(cmd, "docker");
      assert.deepEqual(args, ["--config", engine.args[1], "--host", socket === colima ? "unix://" + socket : socket,
        "version", "--format", "{{.Server.Os}}"]);
      assert.equal(env.HOME, home);
      assert.ok(!Object.keys(env).some(key => /^(DOCKER_|SWITCHYARD_|HTTPS_PROXY)/.test(key)));
      assert.deepEqual(JSON.parse(readFileSync(join(engine.args[1], "config.json"))), { auths: { "unused.invalid": {} } });
    } finally {
      engine.dispose();
    }
    assert.equal(existsSync(engine.args[1]), false);
  }
});

test("a failed explicit preview socket never falls back to another context or engine", async t => {
  const { calls } = isolatedDocker(t, false);
  await assert.rejects(localEngine([], colima), /--docker-socket/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args[3], "unix://" + colima);
  assert.equal(existsSync(calls[0].args[1]), false);
});

test("an isolated default context that misses Colima suggests --docker-socket without probing another home", async t => {
  const { calls, home } = isolatedDocker(t, false);
  delete process.env.DOCKER_CONTEXT;
  delete process.env.DOCKER_HOST;
  delete process.env.DOCKER_CONFIG;
  await assert.rejects(localEngine(), /HOME is isolated.*--docker-socket/);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args.slice(0, 2), ["context", "inspect"]);
  assert.ok(calls.every(call => call.env.HOME === home));
  assert.equal(calls[1].args[3], "unix:///var/run/docker.sock");
});

test("remote, malformed, relative and credential-bearing preview sockets are rejected before spawning", async t => {
  const { calls } = isolatedDocker(t);
  for (const value of ["", "docker.sock", "~/docker.sock", "ssh://canary@other", "tcp://127.0.0.1:2375",
    "//other/pipe/docker_engine", "npipe:////other/pipe/docker_engine", "unix://other/docker.sock",
    "unix:////other/share", "unix:///tmp/docker.sock?canary", "/tmp/\ndocker.sock", "/sy_pair_" + "a".repeat(32)]) {
    await assert.rejects(localEngine([], value), /--docker-socket/);
  }
  delete process.env.DOCKER_CONTEXT;
  await assert.rejects(localEngine(), /--docker-socket/); // ambient TCP is forbidden too
  assert.deepEqual(calls, []);
});

test("join requires explicit app permission for --docker-socket and redacts invalid endpoints", t => {
  const home = mkdtempSync(join(tmpdir(), "switchyard-join-socket-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  for (const allow of [false, true]) {
    const result = childProcess.spawnSync(process.execPath, [cli, "join", "http://127.0.0.1:1",
      ...(allow ? ["--allow-apps"] : []), "--docker-socket", "ssh://canary@other.invalid"], {
      env: { HOME: home, USERPROFILE: home, SWITCHYARD_CONFIG: join(home, "config.json"), PATH: home,
        SystemRoot: process.env.SystemRoot, DOCKER_HOST: "unix:///missing.sock", DOCKER_SOCKET: "/missing.sock" },
      input: "", encoding: "utf8", timeout: 10_000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, allow ? /local Docker engine/ : /--docker-socket requires --allow-apps/);
    assert.doesNotMatch(result.stderr + result.stdout, /canary/);
  }
});
