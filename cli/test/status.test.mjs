import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { mock } from "node:test";

import { defaultConfig, inspectHttpLogsEnabled, saveConfig, statusCommand } from "../dist/lib.js";

function details(overrides = {}) {
  return {
    State: { Running: true },
    Config: { Env: ["SWITCHYARD_NETWORK_LOGS=1", "SWITCHYARD_NETWORK_LOGS_PATH=/var/log/switchyard-traefik-access/access.log"] },
    Mounts: [{ Type: "bind", Source: "/etc/dokploy/traefik/dynamic/switchyard-access", Destination: "/var/log/switchyard-traefik-access", RW: false }],
    ...overrides,
  };
}

test("status requires a running enabled reader and its exact read-only mount", () => {
  assert.equal(inspectHttpLogsEnabled(details()), true);
  assert.equal(inspectHttpLogsEnabled(details({ Mounts: [{ Type: "bind", Source: "/etc/dokploy/traefik/dynamic/access.log", Destination: "/var/log/switchyard-traefik-access/access.log", RW: false }] })), true);
  for (const value of [null, [], {}, details({ State: { Running: false } }), details({ Config: { Env: [] } }), details({ Mounts: [] }), details({ Config: { Env: ["SWITCHYARD_NETWORK_LOGS=1", "SWITCHYARD_NETWORK_LOGS_PATH=/etc/passwd"] } })]) {
    assert.equal(inspectHttpLogsEnabled(value), false);
  }
  for (const patch of [{ RW: true }, { RW: undefined }, { Type: "volume" }, { Source: "/etc/dokploy/traefik/dynamic" }, { Destination: "/etc/dokploy/traefik" }]) {
    assert.equal(inspectHttpLogsEnabled(details({ Mounts: [{ ...details().Mounts[0], ...patch }] })), false);
  }
});

test("status reports the inspected running state and never prints container credentials", async () => {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-status-"));
  const previous = process.env.SWITCHYARD_CONFIG;
  process.env.SWITCHYARD_CONFIG = join(dir, "config.json");
  let inspected = details();
  inspected.Config.Env.push("DOKPLOY_PASSWORD=private-password");
  const output = [];
  const logger = mock.method(console, "log", (value) => output.push(String(value)));
  const spawn = mock.method(childProcess, "spawn", (command, args) => {
    assert.equal(command, "docker");
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    const stdout = args[0] === "inspect" ? JSON.stringify(inspected) : args[0] === "version" ? "28.0.0" : "";
    queueMicrotask(() => {
      child.stdout.end(stdout);
      child.emit("close", 0);
    });
    return child;
  });
  syncBuiltinESMExports();
  try {
    saveConfig({ ...defaultConfig(), httpLogsSource: "/etc/dokploy/traefik/dynamic/switchyard-access/access.log" });
    await statusCommand();
    assert.match(output.join("\n"), /HTTP logs: on/);
    assert.ok(!output.join("\n").includes("private-password"));
    output.length = 0;
    inspected.State.Running = false;
    await statusCommand();
    assert.match(output.join("\n"), /HTTP logs: off.*run `switchyard up`/);
    assert.ok(!output.join("\n").includes("private-password"));
    assert.equal(spawn.mock.callCount(), 12);
  } finally {
    logger.mock.restore();
    spawn.mock.restore();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.SWITCHYARD_CONFIG;
    else process.env.SWITCHYARD_CONFIG = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
