import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";

import { darwinEngineCandidates, defaultConfig, dockerDesktopPlatform, dockerHostUrl, dokployPublishSpec, engineFallbackHint } from "../dist/lib.js";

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

test("dokployPublishSpec: Colima uses host mode so QEMU can forward the port", () => {
  assert.equal(
    dokployPublishSpec(3000, "unix:///Users/someone/.colima/default/docker.sock"),
    "published=3000,target=3000,mode=host",
  );
  assert.equal(dokployPublishSpec(3000, ""), "published=3000,target=3000");
  assert.equal(dokployPublishSpec(3000, "unix:///var/run/docker.sock"), "published=3000,target=3000");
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
  "info --format {{ .Swarm.LocalNodeState }}") echo inactive ;;
  "swarm init") echo "Error response from daemon: ${problem}" >&2; exit 1 ;;
  "service ls --format json") for name in dokploy dokploy-postgres dokploy-redis; do echo "{\\"Name\\":\\"$name\\",\\"Replicas\\":\\"1/1\\"}"; done ;;
esac
`, { mode: 0o755 });
    process.env.PATH = `${dir}${delimiter}${path}`;
    const install = dockerDesktopPlatform.ensureDokploy({ ...defaultConfig("docker-desktop"), store: false }, { force: false }, () => {});
    if (retried) await install;
    else await assert.rejects(install, /docker swarm init failed:\nError response from daemon: bridge driver is missing/);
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
  "info "*) echo active ;;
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
  "info "*) echo active ;;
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
