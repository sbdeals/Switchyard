import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const source = fileURLToPath(new URL("../../scripts/local-ingress.sh", import.meta.url));
const unix = { skip: process.platform === "win32" };
const socket = "unix:///tmp/Selected engine/docker.sock";

// Only the shims are on PATH. Run the real CLI and Linux script with both
// root and a sudo that starts from a different Docker selection.
function proxy(t, { mac = false, bundled = false, root = false, drift = false, action = "down", context = "selected " + socket, env = {} }) {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-proxy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const platform = join(dir, "platform.mjs");
  writeFileSync(platform, 'Object.defineProperty(process, "platform", { value: process.env.OS }); process.getuid = () => Number(process.env.TEST_UID);');
  const shim = (name, ...lines) => writeFileSync(join(dir, name), ["#!/bin/bash", "set -e", ...lines].join("\n") + "\n", { mode: 0o700 });
  shim("sudo",
    "export DOCKER_HOST=ssh://other.invalid DOCKER_CONTEXT=other",
    'while [[ "$1" == *=* ]]; do export "$1"; shift; done',
    'exec "$@"');
  shim("bash",
    '[[ "$1" == */local-ingress.sh ]] || exit 9',
    'shift',
    'exec /bin/bash "$SOURCE" "$@"');
  shim("docker",
    'echo "$1|$DOCKER_HOST|$DOCKER_CONTEXT" >> "$HOME/calls"',
    'case "$1" in',
    '  context) echo "$CONTEXT" ;;',
    '  version) [[ "$DOCKER_HOST" == "$ACTIVE" ]] ;;',
    '  info) if [[ -n "$SWITCHYARD_EXPECTED_DOCKER_ID" && "$DRIFT" == 1 ]]; then echo different; else echo selected-id; fi ;;',
    '  container|inspect) exit 1 ;;',
    '  rm) exit 0 ;;',
    '  *) exit 9 ;;',
    'esac');
  const config = join(dir, "config.json");
  writeFileSync(config, JSON.stringify({ platform: mac ? "docker-desktop" : "linux", localIngress: action === "down" }));
  const engine = bundled ? join(dir, ".orbstack", "run") : join(dir, ".colima", "default");
  mkdirSync(engine, { recursive: true });
  writeFileSync(join(engine, "docker.sock"), "");
  if (bundled) {
    mkdirSync(join(dir, ".orbstack", "bin"));
    renameSync(join(dir, "docker"), join(dir, ".orbstack", "bin", "docker"));
  }
  const active = mac ? "unix://" + join(engine, "docker.sock") : socket;
  const result = spawnSync(process.execPath, ["--import", pathToFileURL(platform).href, cli, "local-ingress", action], {
    env: { PATH: dir, HOME: dir, SWITCHYARD_CONFIG: config, SOURCE: source, DRIFT: drift ? "1" : "0",
      OS: mac ? "darwin" : "linux", TEST_UID: root ? "0" : "1000", ACTIVE: active,
      CONTEXT: context, DOCKER_SOCKET: join(dir, "missing.sock"), ...env },
    encoding: "utf8", timeout: 10_000,
  });
  const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
  return { result, calls, active, saved: JSON.parse(readFileSync(config, "utf8")) };
}

for (const root of [true, false]) {
  test("Linux proxy pins the inspected endpoint through " + (root ? "root bash" : "sudo"), unix, t => {
    const { result, calls, saved } = proxy(t, { root, env: { DOCKER_CONTEXT: "selected", DOCKER_HOST: "unix:///stale.sock" } });
    assert.equal(result.status, 0, result.stderr);
    // A Linux proxy shutdown ends at proxy removal, without inspecting,
    // pulling or recreating the dashboard even with a different CLI version.
    assert.deepEqual(calls.slice(1), ["version", "info", "info", "rm"].map(cmd => cmd + "|" + socket + "|"));
    assert.equal(saved.localIngress, false);
  });
}

test("a changed Docker engine under sudo stops proxy startup before mutation", unix, t => {
  const { result, calls, saved } = proxy(t, { action: "up", drift: true });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Docker engine changed/);
  assert.deepEqual(calls.map(call => call.split("|")[0]), ["context", "version", "info", "info"]);
  assert.equal(saved.localIngress, false);
});

test("macOS keeps routing disabled when the selected engine lacks the Dokploy network", unix, t => {
  const { result, calls, active, saved } = proxy(t, { mac: true, action: "up", context: "default unix:///missing.sock" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Network dokploy-network is missing/);
  assert.equal(calls.at(-1), "network|" + active + "|");
  assert.equal(saved.localIngress, false);
});

for (const bundled of [false, true]) {
  test("macOS local proxy discovers and pins " + (bundled ? "OrbStack with its bundled CLI" : "Colima"), unix, t => {
    const { result, calls, active } = proxy(t, { mac: true, bundled, context: "default unix:///missing.sock" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(calls[1], "version|unix:///missing.sock|");
    assert.equal(calls[2], "version|" + active + "|");
    assert.ok(calls.length > 3 && calls.slice(2).every(call => call.endsWith("|" + active + "|")));
  });
}

for (const [label, context, env] of [
  ["explicit socket", "default unix:///missing.sock", { DOCKER_HOST: "unix:///missing.sock" }],
  ["explicit context", "default unix:///missing.sock", { DOCKER_CONTEXT: "default" }],
  ["remote context", "default ssh://other.invalid", {}],
]) {
  test("macOS local proxy never substitutes a discovered engine for a failed " + label, unix, t => {
    const { result, calls, active, saved } = proxy(t, { mac: true, context, env });
    assert.equal(result.status, 1);
    assert.ok(!calls.some(call => call.includes(active)));
    assert.ok(calls.every(call => /^(context|version)\|/.test(call)));
    assert.equal(saved.localIngress, true);
  });
}
