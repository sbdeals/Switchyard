import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import * as crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { win32 } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

// Electron bundles the CLI sources directly. Exercise both against the same
// isolated Windows environment, with no host filesystem, processes or engine.
function windows(env, modules, globals = {}) {
  const imports = {
    "node:path": win32, "node:events": { EventEmitter }, "node:async_hooks": { AsyncLocalStorage },
    "node:crypto": crypto, "node:os": { totalmem: () => 16 * 2 ** 30 },
    "logging.js": { log() {}, onLog() {}, recentLogs: () => [] },
    ...modules,
  };
  return (name, dir = "../src/main") => {
    const source = readFileSync(new URL(`${dir}/${name}.ts`, import.meta.url), "utf8");
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    const exports = {};
    runInNewContext(outputText, {
      ...globals, exports, process: { platform: "win32", env },
      require: id => imports[id] ?? imports[id.split("/").at(-1)] ?? {},
    });
    imports[name + ".js"] = exports;
    return exports;
  };
}

test("Windows Electron setup detects the native Docker Desktop executable and CLI", () => {
  const app = "C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe";
  const bin = "C:\\Program Files\\Docker\\Docker\\resources\\bin";
  const files = new Set(["/Applications/Docker.app"]);
  const env = { PATH: "C:\\Windows" };
  const launches = [];
  const load = windows(env, {
    "node:fs": { existsSync: file => files.has(file) },
    "node:child_process": { spawn: (exe, args, opts) => ({
      unref: () => launches.push([exe, ...args, opts.detached, opts.stdio]),
    }) },
  });
  const prereqs = load("prereqs");
  assert.equal(prereqs.dockerDesktopInstalled(), false);
  assert.match(prereqs.installerUrl(), /^https:\/\/desktop\.docker\.com\/win\/.*Installer\.exe$/);
  files.add(app);
  files.add(bin);
  assert.equal(prereqs.dockerDesktopInstalled(), true);
  prereqs.augmentPath();
  prereqs.augmentPath();
  assert.equal(env.PATH, bin + ";C:\\Windows");
  prereqs.launchDockerDesktop();
  assert.deepEqual(launches, [[app, true, "ignore"]]);
});

test("Windows Electron reuses the Docker Desktop dashboard hash on the native pipe and bypasses reuse in recovery", async () => {
  const version = "1.2.0";
  const env = {};
  const coreId = "a".repeat(64);
  const calls = [];
  const responses = {
    version: "27.0.0",
    context: "desktop-linux npipe:////./pipe/dockerDesktopLinuxEngine",
    "dokploy-network": "overlay",
    "switchyard-core": coreId + "|bridge|local|false|false|true",
  };
  const load = windows(env, {
    "node:fs": { existsSync: () => false },
    "node:child_process": { spawn(exe, args, opts) {
      assert.equal(exe, "docker");
      const [kind, action, name] = args;
      const key = kind === "network" || kind === "container" ? name : kind;
      calls.push(key);
      if (kind === "inspect") assert.equal(action, "switchyard");
      else if (kind !== "version") assert.equal(action, "inspect");
      if (kind !== "context" && kind !== "version") assert.equal(opts.env.DOCKER_CONTEXT, "desktop-linux");
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter() });
      queueMicrotask(() => { child.stdout.emit("data", responses[key]); child.emit("close", 0); });
      return child;
    } },
    "version.js": { CLI_VERSION: version, DESKTOP_VERSION: version },
    "swarm.js": { servicePublishedPort: () => ({ PublishedPort: 3000 }) },
    "desktop-swarm.js": { ensureDesktopSwarm() { calls.push("manager"); throw Error("Stop before changes"); } },
  });
  const core = name => load(name, "../../cli/src/core");
  core("util");
  const docker = core("docker");
  core("switchyard-data");
  const config = core("config");
  const cfg = { ...config.defaultConfig(), adminEmail: "owner@example.invalid", adminPassword: "fixture", sessionSecret: "fixture" };
  config.loadHostConfig = () => ({ config: cfg, existed: true });
  const container = core("switchyard-container");
  container.waitSwitchyardHealthy = () => ({ shallow: true, deep: true, version });
  const plan = container.renderContainer(cfg, version, false);
  const ports = { "3001/tcp": [{ HostIp: "127.0.0.1", HostPort: "3001" }] };
  // Both the provisioning check and Electron's read-only startup check must
  // agree with an existing, non-Colima Desktop container.
  responses.inspect = [true, coreId, plan.hash, true, "overlay"].join("|");
  responses.switchyard = [true, plan.image, true, plan.hash, "overlay", coreId, JSON.stringify(ports)].join("|");
  const result = await docker.withDesktopDockerContext(() => container.ensureSwitchyard(cfg, version, () => {}));
  assert.equal(result, "unchanged");
  assert.deepEqual(calls, ["context", "dokploy-network", "switchyard-core", "inspect"]);

  calls.length = 0;
  load("prereqs");
  load("problems");
  const { Orchestrator } = load("orchestrator");
  const app = new Orchestrator();
  await app.run();
  assert.equal(app.currentPhase(), "ready");
  assert.deepEqual(calls, ["version", "context", "switchyard", "dokploy-network", "switchyard-core"]);

  calls.length = 0;
  env.SWITCHYARD_RECOVERY = "1";
  await new Orchestrator().run();
  assert.deepEqual(calls, ["version", "context", "manager"]);
});

test("Windows Electron computer use waits for NOCA readiness and cancels on loss of supervision", async () => {
  const revision = "4a37b810-c861-40d7-b713-816a4712a950";
  const id = revision + ".2a390227-a587-4881-838a-eba217033910";
  const events = [];
  const child = Object.assign(new EventEmitter(), {
    stdin: Object.assign(new EventEmitter(), { end: () => events.push("end") }),
    stdout: new EventEmitter(), exitCode: null, signalCode: null,
  });
  const env = { LOCALAPPDATA: "C:\\Local", SystemRoot: "C:\\Windows" };
  const load = windows(env, {
    "node:fs/promises": {
      lstat: async () => ({ isFile: () => true, size: 72, nlink: 1 }),
      readFile: async () => JSON.stringify({ revision }),
    },
    "node:child_process": { spawn() { events.push("spawn"); return child; } },
    "autologin.js": { SESSION_COOKIE: "fixture" },
    "computer-overlay.js": { showComputerOverlay() {
      events.push("overlay");
      return { ready: true, visible: () => true, stopping() {}, close: () => events.push("close") };
    } },
  }, {
    AbortController, AbortSignal, setInterval() {}, clearInterval() {},
    async fetch(_, { body }) {
      const action = body && JSON.parse(body).action;
      if (action) events.push(action);
      const state = action === "ready" ? "active" : "pending";
      return Response.json({ session: action === "cancel" ? null : { id, state, name: "Phil" } });
    },
  });
  const ses = {
    fetch: async () => Response.json([{ controller: "computer", revision }]),
    cookies: { get: async () => [{ value: "fixture" }] },
  };
  load("computer-session");
  const controller = load("noca").watchComputerController(ses, "http://127.0.0.1:3001", () => true, "fixture");
  await setImmediate();
  assert.deepEqual(events, ["spawn"]);
  child.stdout.emit("data", Buffer.from([1]));
  await setImmediate();
  assert.deepEqual(events, ["spawn", "overlay", "ready"]);
  child.stdout.emit("end");
  await setImmediate();
  assert.deepEqual(events, ["spawn", "overlay", "ready", "end", "cancel", "close"]);
  controller.stop();
});
