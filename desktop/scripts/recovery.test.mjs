import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("../src/main/orchestrator.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});

// Exercise the real startup flow with an isolated process environment. No
// Docker client, host configuration, network or filesystem access in the VM.
async function start(env, failAt, engine = "Docker Desktop", stopped = false) {
  const calls = [], logs = [];
  const record = (name) => {
    calls.push(name);
    if (failAt === name) throw new Error(`Failed ${name}`);
  };
  const config = {
    platform: "docker-desktop", dokployPort: 3000, dashboardPort: 3001,
    adminEmail: "admin@example.invalid", adminPassword: "fixture", sessionSecret: "fixture",
    localIngress: true, httpLogs: true,
  };
  const modules = {
    "node:events": { EventEmitter },
    "logging.js": { log: (m) => logs.push(m), onLog() {}, recentLogs: () => logs },
    "prereqs.js": { augmentPath() {} },
    "config.js": {
      loadHostConfig: () => ({ config, path: "test.json" }),
      assertLocalDokployEndpoint: () => record("validate"), saveConfig: () => record("save"),
    },
    "docker.js": {
      dockerAvailability: () => stopped ? "no-daemon" : "ok", desktopEngineName: () => engine,
      dockerOk: () => true, withDesktopDockerContext: (fn) => fn(),
    },
    "desktop-swarm.js": { ensureDesktopSwarm: () => { record("manager"); return "expected"; } },
    "swarm.js": { serviceExists: () => true, servicePublishedPort: () => ({ PublishedPort: 3000 }) },
    "docker-desktop.js": { dockerDesktopPlatform: {
      ensureDokploy: (_, opts) => {
        assert.equal(opts.swarm, "expected");
        assert.equal(opts.force, false);
        record("dokploy");
      },
      localIngress: () => record("ingress"),
    } },
    "dokploy-api.js": {
      waitHttpReady: () => true, signInProbe: () => { record("sign-in"); return "ok"; },
    },
    "repair.js": { repairComposeStacks: () => { record("repair"); return { repaired: [], failures: [] }; } },
    "http-logs.js": { ensureHttpLogs: async () => record("http-logs") },
    "switchyard-container.js": {
      ensureSwitchyard: () => { record("dashboard"); return "unchanged"; },
      waitSwitchyardHealthy: () => { record("health"); return { shallow: true, deep: true }; },
      oldDashboardNote: () => "",
    },
  };
  const exports = {};
  runInNewContext(outputText, { exports, process: { env, platform: "darwin" }, require: (id) => modules[id.split("/").at(-1)] ?? {} });
  const orchestrator = new exports.Orchestrator();
  let wizard;
  orchestrator.on("state", state => {
    if (state.phase !== "wizard" || !stopped) return;
    wizard = state.wizard;
    stopped = false;
    queueMicrotask(() => orchestrator.handleAction("recheckDocker"));
  });
  await orchestrator.run();
  return { calls, logs, phase: orchestrator.currentPhase(), steps: orchestrator.snapshot().steps, wizard };
}

for (const engine of ["Colima", "OrbStack"]) {
  test(`startup identifies ${engine} and waits for its restart without launching Docker Desktop`, async () => {
    const { wizard, steps, phase } = await start({}, undefined, engine, true);
    assert.equal(phase, "ready");
    assert.equal(wizard.kind, "start-failed");
    assert.ok(wizard.message.includes(engine));
    assert.doesNotMatch(wizard.message, /Docker Desktop/);
    const step = steps.find(item => item.id === "engine");
    assert.equal(step.label, "Container engine");
    assert.equal(step.note, engine);
    assert.equal(step.status, "done");
  });
}

test("recovery keeps manager, configuration, sign-in and dashboard checks but skips optional work", async () => {
  const { calls, logs, phase } = await start({ SWITCHYARD_RECOVERY: "1" });
  assert.equal(phase, "ready");
  assert.deepEqual(calls, ["manager", "validate", "save", "dokploy", "sign-in", "save", "dashboard", "health"]);
  assert.match(logs.join("\n"), /Recovery mode.*Compose repairs.*HTTP log setup.*local ingress/);
  assert.doesNotMatch(logs.join("\n"), /fixture/);
});

test("normal startup and other values still run all enabled services", async () => {
  for (const env of [{}, { SWITCHYARD_RECOVERY: "0" }]) {
    const { calls, logs, phase } = await start(env);
    assert.equal(phase, "ready");
    assert.deepEqual(calls, ["manager", "validate", "save", "dokploy", "sign-in", "save", "repair",
      "http-logs", "save", "dashboard", "health", "ingress"]);
    assert.doesNotMatch(logs.join("\n"), /Recovery mode/);
  }
});

test("recovery still stops before configuration writes if the manager is unavailable", async () => {
  const { calls, phase } = await start({ SWITCHYARD_RECOVERY: "1" }, "manager");
  assert.equal(phase, "error");
  assert.deepEqual(calls, ["manager"]);
});
