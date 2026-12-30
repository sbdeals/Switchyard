import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";

import { darwinEngineCandidates, defaultConfig, dockerDesktopPlatform, dockerHostUrl, engineFallbackHint, probeDocker } from "../dist/lib.js";

const HOME = "/Users/someone";

test("darwinEngineCandidates: well-known OrbStack and Colima locations", () => {
  const cands = darwinEngineCandidates(HOME);
  assert.deepEqual(
    cands.map((c) => c.name),
    ["OrbStack", "Colima"],
  );

  const orbstack = cands.find((c) => c.name === "OrbStack");
  assert.equal(orbstack.socketPath, join(HOME, ".orbstack", "run", "docker.sock"));
  // OrbStack bundles a docker CLI shim usable when none is on PATH.
  assert.equal(orbstack.cliPath, join(HOME, ".orbstack", "bin", "docker"));

  const colima = cands.find((c) => c.name === "Colima");
  assert.equal(colima.socketPath, join(HOME, ".colima", "default", "docker.sock"));
  // Colima relies on a separately installed docker CLI.
  assert.equal(colima.cliPath, undefined);
});

test("dockerHostUrl: unix socket URL", () => {
  assert.equal(dockerHostUrl("/Users/someone/.colima/default/docker.sock"), "unix:///Users/someone/.colima/default/docker.sock");
});

test("engineFallbackHint: nothing found -> no hint", () => {
  assert.equal(engineFallbackHint([], true), undefined);
  assert.equal(engineFallbackHint([], false), undefined);
});

test("engineFallbackHint: socket without a docker CLI suggests installing one", () => {
  const [, colima] = darwinEngineCandidates(HOME);
  const hint = engineFallbackHint([colima], false);
  assert.match(hint, /Colima/);
  assert.match(hint, /brew install docker/);
  assert.ok(hint.includes(colima.socketPath));
  // Must not send the user to install Docker Desktop.
  assert.doesNotMatch(hint, /Docker Desktop/);
});

test("engineFallbackHint: dead socket with a CLI suggests starting the engine and DOCKER_HOST", () => {
  const cands = darwinEngineCandidates(HOME);
  const hint = engineFallbackHint(cands, true);
  assert.match(hint, /OrbStack/);
  assert.match(hint, /Colima/);
  assert.match(hint, /colima start/);
  // Precise DOCKER_HOST escape hatch, pointing at the first found socket.
  assert.ok(hint.includes(`DOCKER_HOST=${dockerHostUrl(cands[0].socketPath)}`));
  assert.doesNotMatch(hint, /brew install/);
});

function macProbe(t) {
  const home = mkdtempSync(join(tmpdir(), "switchyard-probe-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
    DOCKER_HOST: process.env.DOCKER_HOST, DOCKER_CONTEXT: process.env.DOCKER_CONTEXT };
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    Object.defineProperty(process, "platform", platform);
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
  process.env.HOME = process.env.USERPROFILE = home;
  delete process.env.DOCKER_HOST;
  delete process.env.DOCKER_CONTEXT;
  mkdirSync(join(home, ".colima", "default"), { recursive: true });
  const socket = join(home, ".colima", "default", "docker.sock");
  writeFileSync(socket, "");
  const state = {
    home, socket, calls: [], context: "default unix:///var/run/docker.sock",
    bundledOnly: false, active: dockerHostUrl(socket),
  };
  t.mock.method(childProcess, "spawn", (cmd, args, { env, timeout }) => {
    state.calls.push([cmd, args[0], env.DOCKER_HOST, env.DOCKER_CONTEXT, timeout]);
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter() });
    queueMicrotask(() => {
      if (state.bundledOnly && cmd === "docker") return child.emit("close", 127);
      if (args[0] === "context") {
        if (state.context === null) return child.emit("close", 1);
        child.stdout.emit("data", state.context);
        return child.emit("close", 0);
      }
      child.emit("close", env.DOCKER_HOST === state.active ? 0 : 1);
    });
    return child;
  });
  syncBuiltinESMExports();
  return state;
}

test("macOS bounds automatic socket probes and never substitutes Colima for a failed explicit target", async t => {
  const { socket, calls } = macProbe(t);
  assert.equal((await probeDocker()).availability, "ok");
  assert.deepEqual(calls.splice(0), [
    ["docker", "version", undefined, undefined, 10_000],
    ["docker", "context", undefined, undefined, 5_000],
    ["docker", "version", dockerHostUrl(socket), undefined, 10_000],
  ]);
  process.env.DOCKER_HOST = "unix:///missing.sock";
  assert.deepEqual(await probeDocker(), { availability: "no-daemon" });
  delete process.env.DOCKER_HOST;
  process.env.DOCKER_CONTEXT = "missing";
  assert.deepEqual(await probeDocker(), { availability: "no-daemon" });
  assert.deepEqual(calls, [
    ["docker", "version", "unix:///missing.sock", undefined, 10_000],
    ["docker", "version", undefined, "missing", 10_000],
  ]);
});

test("macOS retries honor docker context use even if the last fallback is still running", async t => {
  const fixture = macProbe(t);
  assert.equal((await probeDocker()).availability, "ok");
  fixture.calls.length = 0;
  for (const context of [
    "colima-work unix:///Users/test/.colima/work/docker.sock",
    "desktop-linux unix:///Users/test/.docker/run/docker.sock",
    "default ssh://remote.invalid", "malformed", null,
  ]) {
    fixture.context = context;
    assert.deepEqual(await probeDocker(), { availability: "no-daemon" });
    assert.deepEqual(fixture.calls.splice(0), [
      ["docker", "version", undefined, undefined, 10_000],
      ["docker", "context", undefined, undefined, 5_000],
    ]);
  }
});

test("a bundled OrbStack CLI honors the selected profile before discovering an alternative socket", async t => {
  const fixture = macProbe(t);
  const [{ cliPath, socketPath }] = darwinEngineCandidates(fixture.home);
  const pathBefore = process.env.PATH;
  mkdirSync(join(fixture.home, ".orbstack", "bin"), { recursive: true });
  mkdirSync(join(fixture.home, ".orbstack", "run"), { recursive: true });
  writeFileSync(cliPath, "");
  writeFileSync(socketPath, "");
  fixture.bundledOnly = true;
  fixture.active = dockerHostUrl(socketPath);
  fixture.context = "colima-work unix:///Users/test/.colima/work/docker.sock";
  assert.deepEqual(await probeDocker(), { availability: "no-daemon" });
  assert.deepEqual(fixture.calls.splice(0).filter(([cmd]) => cmd === cliPath), [
    [cliPath, "context", undefined, undefined, 5_000],
    [cliPath, "version", undefined, undefined, 10_000],
  ]);
  fixture.context = "default unix:///var/run/docker.sock";
  const found = await probeDocker();
  assert.equal(found.availability, "ok");
  assert.match(found.engine, /^OrbStack /);
  assert.deepEqual(fixture.calls.at(-1), [cliPath, "version", fixture.active, undefined, 10_000]);
  assert.equal(process.env.PATH, pathBefore);
  // A later startup can use a newly available CLI and selected daemon.
  fixture.bundledOnly = false;
  fixture.active = undefined;
  fixture.calls.length = 0;
  assert.deepEqual(await probeDocker(), { availability: "ok" });
  assert.deepEqual(fixture.calls, [["docker", "version", undefined, undefined, 10_000]]);
});

for (const [situation, problem, retried] of [
  ["has several addresses, as in WSL", "could not choose an IP address to advertise since this system has multiple addresses on different interfaces (10.255.255.254 on lo and 172.29.115.227 on eth0) - specify one with --advertise-addr", true],
  ["can't start a Swarm at all", "bridge driver is missing", false],
]) {
  test(`install where Docker ${situation}`, { skip: process.platform === "win32" }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-swarm-"));
    const path = process.env.PATH;
    t.after(() => { process.env.PATH = path; rmSync(dir, { recursive: true, force: true }); });
    writeFileSync(join(dir, "docker"), `#!/bin/sh
echo "$*" >> "${dir}/calls"
case "$*" in
  "info "*)
    if [ -e "${dir}/initialized" ]; then echo '["desktop","active",true,""]'
    else echo '["desktop","inactive",false,""]'; fi ;;
  "swarm init") echo "Error response from daemon: ${problem}" >&2; exit 1 ;;
  "swarm init --advertise-addr 127.0.0.1") touch "${dir}/initialized" ;;
  "node ls --quiet") echo node1 ;;
  "network inspect "*) echo "overlay swarm true" ;;
  "service ls --format json") for name in dokploy dokploy-postgres dokploy-redis; do echo "{\\"Name\\":\\"$name\\",\\"Replicas\\":\\"1/1\\"}"; done ;;
esac
`, { mode: 0o755 });
    process.env.PATH = `${dir}${delimiter}${path}`;
    const install = dockerDesktopPlatform.ensureDokploy({ ...defaultConfig("docker-desktop"), store: false }, { force: false }, () => {});
    if (retried) await install;
    else await assert.rejects(install, /Docker could not initialize Swarm.*networking settings/);
    assert.deepEqual(readFileSync(join(dir, "calls"), "utf8").split("\n").filter((call) => call.startsWith("swarm ")),
      ["swarm init", ...(retried ? ["swarm init --advertise-addr 127.0.0.1"] : [])]);
  });
}

for (const disappears of [true, false]) {
  test(`Docker Desktop re-run when Redis ${disappears ? "disappears during startup" : "stays at 0/1"}`, { skip: process.platform === "win32" }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-redis-"));
    const path = process.env.PATH;
    t.after(() => { process.env.PATH = path; rmSync(dir, { recursive: true, force: true }); });
    writeFileSync(join(dir, "docker"), `#!/bin/sh
case "$*" in
  "info "*) echo '["desktop","active",true,""]' ;;
  "node ls --quiet") echo node1 ;;
  "network inspect "*) echo "overlay swarm true" ;;
  "service ls --format json")
    echo '{"Name":"dokploy-postgres","Replicas":"1/1"}'
    if [ -f "${dir}/polled" ]; then
      echo '{"Name":"dokploy","Replicas":"1/1"}'
      ${disappears} && exit 0
    else
      touch "${dir}/polled"
      echo '{"Name":"dokploy","Replicas":"0/1"}'
    fi
    echo '{"Name":"dokploy-redis","Replicas":"0/1"}' ;;
esac
`, { mode: 0o755 });
    process.env.PATH = `${dir}${delimiter}${path}`;
    let waits = 0;
    t.mock.method(globalThis, "setTimeout", (resume) => {
      assert.equal(++waits, 1, "only Dokploy should delay startup");
      return setImmediate(resume);
    });
    const logs = [];
    await dockerDesktopPlatform.ensureDokploy({ ...defaultConfig("docker-desktop"), store: false }, { force: false }, (line) => logs.push(line));
    assert.deepEqual(logs.filter((line) => line.includes("still converging")), ["  still converging: dokploy"]);
  });
}

for (const [situation, failures] of [["is back within a minute", 15], ["has stopped", 1000]]) {
  test(`install during which Docker ${situation}`, { skip: process.platform === "win32" }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-stopped-"));
    const path = process.env.PATH;
    t.after(() => { process.env.PATH = path; rmSync(dir, { recursive: true, force: true }); });
    writeFileSync(join(dir, "docker"), `#!/bin/sh
case "$*" in
  "info "*) echo '["desktop","active",true,""]' ;;
  "node ls --quiet") echo node1 ;;
  "network inspect "*) echo "overlay swarm true" ;;
  "service ls --format json")
    echo >> "${dir}/polls"; polls=$(wc -l < "${dir}/polls"); ready=1
    if [ $polls -eq 1 ]; then ready=0
    elif [ $polls -le ${failures} ]; then echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" >&2; exit 1; fi
    for name in dokploy dokploy-postgres dokploy-redis; do echo "{\\"Name\\":\\"$name\\",\\"Replicas\\":\\"$ready/1\\"}"; done ;;
esac
`, { mode: 0o755 });
    process.env.PATH = `${dir}${delimiter}${path}`;
    let now = 0;
    t.mock.method(Date, "now", () => now);
    t.mock.method(globalThis, "setTimeout", (resume, ms) => setImmediate(() => { now += ms; resume(); }));
    const install = dockerDesktopPlatform.ensureDokploy({ ...defaultConfig("docker-desktop"), store: false }, { force: false }, () => {});
    if (failures < 1000) await install;
    else await assert.rejects(install, /Docker has stopped answering: Cannot connect to the Docker daemon.*\nStart it again, then re-run `switchyard up`\./);
    assert.ok(now < 90_000, `${now} ms`);
  });
}
