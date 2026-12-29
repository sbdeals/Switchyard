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
const problems = {};
runInNewContext(ts.transpileModule(readFileSync(new URL("../src/main/problems.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports: problems });

// Exercise the real startup flow with an isolated process environment. No
// Docker client, host configuration, network or filesystem access in the VM.
const version = "1.2.1-beta.1";
const healthy = { shallow: true, deep: true, version };
async function start(env, failAt, signIn = "ok", health = healthy, agent) {
  const calls = [], logs = [];
  const record = (name) => {
    calls.push(name);
    if (failAt === name) throw new Error(`Failed ${name}`);
  };
  const config = {
    platform: "docker-desktop", dokployPort: 3000, dashboardPort: 3001,
    adminEmail: "admin@example.invalid", adminPassword: "fixture", sessionSecret: "fixture",
    localIngress: true, httpLogs: true, ...agent?.config,
  };
  const modules = {
    "node:events": { EventEmitter },
    "version.js": { CLI_VERSION: version, DESKTOP_VERSION: version },
    "problems.js": problems,
    "logging.js": { log: (m) => logs.push(m), onLog() {}, recentLogs: () => logs },
    "prereqs.js": { augmentPath() {} },
    "config.js": {
      loadHostConfig: () => ({ config, path: "test.json", existed: agent?.existed ?? true }),
      assertLocalDokployEndpoint: () => record("validate"), saveConfig: () => record("save"),
    },
    "docker.js": {
      dockerAvailability: () => "ok", dockerOk: () => true, withDesktopDockerContext: (fn) => fn(),
      docker: ([kind, command, name, flag, fields]) => {
        record(kind);
        assert.equal(command, "inspect");
        assert.equal(flag, "--format");
        if (kind === "network") {
          assert.equal(name, "dokploy-network");
          return { code: 0, stdout: "active" };
        }
        assert.equal(name, "switchyard");
        assert.match(fields, /switchyard.config-hash/);
        assert.match(fields, /\.NetworkSettings\.Networks "switchyard-core"/);
        assert.doesNotMatch(fields, /Env|fixture/);
        const bindings = [{ HostIp: "127.0.0.1", HostPort: "3001" }];
        return { code: 0, stdout: [
          agent.running ?? true, agent.image ?? "test:" + version, agent.managed ?? true,
          agent.hash ?? "expected", agent.network ?? "active", agent.core ?? "bridge",
          JSON.stringify({ "3001/tcp": agent.bindings ?? bindings }),
        ].join("|") };
      },
    },
    "desktop-swarm.js": { ensureDesktopSwarm: () => { record("manager"); return "expected"; } },
    "swarm.js": { serviceExists: () => true, servicePublishedPort: () => ({ PublishedPort: agent?.published ?? 3000 }) },
    "docker-desktop.js": { dockerDesktopPlatform: {
      ensureDokploy: (_, opts) => {
        assert.equal(opts.swarm, "expected");
        assert.equal(opts.force, false);
        record("dokploy");
      },
      localIngress: () => record("ingress"),
    } },
    "dokploy-api.js": {
      waitHttpReady: () => true, signInProbe: () => { record("sign-in"); return signIn; },
    },
    "repair.js": { repairComposeStacks: () => { record("repair"); return { repaired: [], failures: [] }; } },
    "http-logs.js": { ensureHttpLogs: async () => record("http-logs") },
    "switchyard-container.js": {
      CONTAINER_NAME: "switchyard", NETWORK_NAME: "dokploy-network", CORE_NETWORK: "switchyard-core",
      inspectDesktopCoreNetwork: () => {
        record("core");
        if (agent.unsafeCore) throw new Error("Incompatible network");
        return agent.missingCore ? null : "bridge";
      },
      renderContainer: (cfg, tag) => {
        assert.equal(cfg, config);
        assert.equal(tag, version);
        return { image: "test:" + tag, hash: "expected" };
      },
      ensureSwitchyard: () => { record("dashboard"); return "unchanged"; },
      waitSwitchyardHealthy: () => { record("health"); return health; },
      oldDashboardNote: () => "",
    },
  };
  const exports = {};
  runInNewContext(outputText, { exports, process: { env }, require: (id) => modules[id.split("/").at(-1)] ?? {} });
  const orchestrator = new exports.Orchestrator();
  let ready;
  orchestrator.once("ready", (info) => { ready = info; });
  await orchestrator.run({ agent: !!agent });
  return { calls, logs, phase: orchestrator.currentPhase(), ready };
}

test("--agent reuses an exact running dashboard without writes, repairs or provisioning", async () => {
  for (const health of [healthy, { ...healthy, deep: false, needsOwner: true }]) {
    const { calls, logs, phase, ready } = await start({}, null, "ok", health, {});
    assert.equal(phase, "ready");
    assert.equal(ready.dashboardUrl, "http://127.0.0.1:3001");
    assert.equal(ready.dokployUrl, "http://localhost:3000");
    assert.equal(ready.needsOwner, health.needsOwner);
    assert.deepEqual(calls, ["container", "network", "core", "health"]);
    assert.doesNotMatch(logs.join("\n"), /fixture/);
  }
});

test("--agent falls back to normal startup for a mismatched, unverified or unhealthy installation", async () => {
  for (const agent of [
    { existed: false }, { config: { expose: true } }, { env: { DOCKER_HOST: "ssh://external.invalid" } },
    { running: false }, { image: "other" }, { managed: false }, { hash: "different" }, { network: "obsolete" },
    { core: "" }, { core: "obsolete" }, { missingCore: true }, { unsafeCore: true },
    { published: 8080 }, { bindings: [] }, { bindings: [{ HostIp: "0.0.0.0", HostPort: "3001" }] },
    { bindings: [{ HostIp: "127.0.0.1", HostPort: "3002" }] },
    { health: { version: "1.2.0" } }, { health: { deep: false } }, { health: { shallow: false } },
  ]) {
    // Stop at the first normal startup step, before it can make any changes.
    const service = await start(agent.env ?? {}, "manager", "ok", { ...healthy, ...agent.health }, agent);
    assert.equal(service.phase, "error");
    assert.equal(service.ready, undefined);
    assert.equal(service.calls.at(-1), "manager");
  }
  const fallback = await start({}, null, "ok", healthy, { hash: "outdated" });
  assert.equal(fallback.phase, "ready");
  assert.ok(fallback.calls.includes("dokploy") && fallback.calls.includes("dashboard"));
});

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

test("a two-step login opens the dashboard for verification and defers Compose repairs", async () => {
  const { calls, logs, phase, ready } = await start({}, null, "two-factor", {
    shallow: true, deep: false, needsOwner: true, deepError: "Two-step sign-in is on.",
  });
  assert.equal(phase, "ready");
  assert.equal(ready.needsOwner, true);
  assert.deepEqual(calls, ["manager", "validate", "save", "dokploy", "sign-in", "save", "http-logs", "save", "dashboard", "health", "ingress"]);
  assert.doesNotMatch(logs.join("\n"), /Signed into Dokploy|fixture/);
});

test("a two-step challenge does not hide an unrelated health check failure", async () => {
  const { phase, ready } = await start({}, null, "two-factor", { shallow: true, deep: false, deepError: "connection refused" });
  assert.equal(phase, "error");
  assert.equal(ready, undefined);
});
