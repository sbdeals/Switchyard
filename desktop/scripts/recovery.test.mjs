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
async function start(env, failAt, signIn = "ok", health = healthy, runtime, opts = {}) {
  const calls = [], logs = [];
  const platform = runtime?.platform ?? "win32";
  let stopped = runtime?.stopped;
  const record = (name) => {
    calls.push(name);
    if (failAt === name) throw new Error(`Failed ${name}`);
  };
  const config = {
    platform: "docker-desktop", dokployPort: 3000, dashboardPort: 3001,
    adminEmail: "admin@example.invalid", adminPassword: "fixture", sessionSecret: "fixture",
    localIngress: true, httpLogs: true, ...runtime?.config,
  };
  const modules = {
    "node:events": { EventEmitter },
    "version.js": { CLI_VERSION: version, DESKTOP_VERSION: version },
    "problems.js": problems,
    "logging.js": { log: (m) => logs.push(m), onLog() {}, recentLogs: () => logs },
    "prereqs.js": {
      augmentPath() {},
      dockerDesktopInstalled: () => runtime?.desktopInstalled ?? true,
      launchDockerDesktop: () => record("launch-desktop"),
      waitDockerReady: () => true,
    },
    "config.js": {
      loadHostConfig: () => ({ config, path: "test.json", existed: runtime?.existed ?? true }),
      assertLocalDokployEndpoint: () => record("validate"), saveConfig: () => record("save"),
    },
    "docker.js": {
      dockerAvailability: () => runtime?.bundledOnly ? "no-cli" : stopped ? "no-daemon" : "ok",
      probeDocker: () => {
        assert.equal(platform, "darwin");
        record("probe");
        return { availability: stopped ? "no-daemon" : "ok" };
      },
      desktopEngineName: () => runtime?.engine ?? "Docker Desktop",
      dockerOk: () => true, withDesktopDockerContext: (fn) => fn(),
      docker: ([kind, command, name, flag, fields]) => {
        record(kind);
        assert.equal(command, "inspect");
        assert.equal(flag, "--format");
        if (kind === "network") {
          assert.equal(name, "dokploy-network");
          return { code: 0, stdout: "active" };
        }
        if (name === "switchyard-traefik") {
          assert.match(fields, /switchyard.config-hash/);
          assert.doesNotMatch(fields, /Env|fixture/);
          return { code: runtime.router === null ? 1 : 0, stdout: runtime.router ?? "true|router|active" };
        }
        assert.equal(name, "switchyard");
        assert.match(fields, /switchyard.config-hash/);
        assert.match(fields, /\.NetworkSettings\.Networks "switchyard-core"/);
        assert.doesNotMatch(fields, /Env|fixture/);
        if (!runtime) return { code: 1, stdout: "" };
        const bindings = [{ HostIp: "127.0.0.1", HostPort: "3001" }];
        return { code: 0, stdout: [
          runtime.running ?? true, runtime.image ?? "test:" + version, runtime.managed ?? true,
          runtime.hash ?? "expected", runtime.network ?? "active", runtime.core ?? "bridge",
          JSON.stringify({ "3001/tcp": runtime.bindings ?? bindings }),
        ].join("|") };
      },
    },
    "desktop-swarm.js": { ensureDesktopSwarm: () => { record("manager"); return "expected"; } },
    "swarm.js": { serviceExists: () => true, servicePublishedPort: () => ({ PublishedPort: runtime?.published ?? 3000 }) },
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
    "local-ingress.js": {
      LOCAL_INGRESS_CONTAINER: "switchyard-traefik",
      renderLocalIngress: () => ({ hash: "router" }),
    },
    "switchyard-container.js": {
      CONTAINER_NAME: "switchyard", NETWORK_NAME: "dokploy-network", CORE_NETWORK: "switchyard-core",
      inspectDesktopCoreNetwork: () => {
        record("core");
        if (runtime.unsafeCore) throw new Error("Incompatible network");
        return runtime.missingCore ? null : "bridge";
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
  runInNewContext(outputText, { exports, process: { env, platform }, require: (id) => modules[id.split("/").at(-1)] ?? {} });
  const orchestrator = new exports.Orchestrator();
  let ready, wizard;
  orchestrator.on("state", state => {
    if (state.phase !== "wizard") return;
    assert.ok(stopped, `Unexpected setup prompt: ${state.wizard.kind}`);
    wizard = state.wizard;
    stopped = false;
    queueMicrotask(() => orchestrator.handleAction("recheckDocker"));
  });
  orchestrator.once("ready", (info) => { ready = info; });
  await orchestrator.run(opts);
  return { calls, logs, orchestrator, phase: orchestrator.currentPhase(), ready, wizard };
}

test("Finder startup uses OrbStack's bundled CLI without a Docker Desktop setup prompt", async () => {
  const runtime = { platform: "darwin", engine: "OrbStack", bundledOnly: true, desktopInstalled: false };
  const { calls, phase, orchestrator } = await start({}, null, "ok", healthy, runtime);
  assert.equal(phase, "ready");
  assert.equal(calls[0], "probe");
  assert.ok(!calls.includes("launch-desktop"));
  assert.equal(orchestrator.snapshot().steps.find(item => item.id === "engine").note, "OrbStack");
});

for (const engine of ["Colima", "OrbStack"]) {
  test(`macOS waits for the selected ${engine} even when Docker Desktop is installed`, async () => {
    for (const agent of [false, true]) {
      const runtime = { platform: "darwin", engine, stopped: true };
      const { calls, wizard, orchestrator, phase } = await start({}, null, "ok", healthy, runtime, { agent });
      assert.equal(phase, "ready");
      assert.equal(wizard.kind, "start-failed");
      assert.ok(wizard.message.includes(engine));
      assert.doesNotMatch(wizard.message, /Docker Desktop/);
      assert.ok(!calls.includes("launch-desktop"));
      assert.deepEqual(calls.slice(0, 2), ["probe", "probe"]);
      assert.equal(calls.includes("manager"), !agent);
      const step = orchestrator.snapshot().steps.find(item => item.id === "engine");
      assert.equal(step.label, "Container engine");
      assert.equal(step.note, engine);
      assert.equal(step.status, "done");
    }
  });
}

test("Docker Desktop still starts on Windows and macOS when selected", async () => {
  for (const platform of ["win32", "darwin"]) {
    const runtime = { platform, stopped: true, desktopInstalled: platform === "darwin" };
    const { calls, wizard, phase } = await start({}, null, "ok", healthy, runtime);
    assert.equal(phase, "ready");
    assert.equal(wizard, undefined);
    assert.equal(calls[platform === "darwin" ? 1 : 0], "launch-desktop");
  }
});

test("normal Windows launch and --agent reuse a verified dashboard without writes or repairs", async () => {
  for (const health of [healthy, { ...healthy, deep: false, needsOwner: true }]) {
    for (const agent of [false, true]) {
      const { calls, logs, phase, ready } = await start({}, null, "ok", health, { config: { localIngress: false } }, { agent });
      assert.equal(phase, "ready");
      assert.equal(ready.dashboardUrl, "http://127.0.0.1:3001");
      assert.equal(ready.dokployUrl, "http://localhost:3000");
      assert.equal(ready.needsOwner, health.needsOwner);
      assert.deepEqual(calls, ["container", "network", "core", "health"]);
      assert.doesNotMatch(logs.join("\n"), /fixture/);
    }
  }
});

test("normal Windows launch checks an enabled router, while --agent keeps its direct path", async () => {
  const { calls } = await start({}, null, "ok", healthy, {});
  assert.deepEqual(calls, ["container", "network", "core", "container", "health"]);
  for (const router of [null, "false|router|active", "true|changed|active", "true|router|old"]) {
    const startup = await start({}, null, "ok", healthy, { router });
    assert.ok(startup.calls.includes("ingress"));
    const direct = await start({}, null, "ok", healthy, { router }, { agent: true });
    assert.deepEqual(direct.calls, ["container", "network", "core", "health"]);
  }
});

test("tray restart still runs the full startup after opening an existing Windows install", async () => {
  const { calls, orchestrator } = await start({}, null, "ok", healthy, {});
  assert.ok(!calls.includes("manager"));
  await orchestrator.run();
  assert.equal(orchestrator.currentPhase(), "ready");
  assert.ok(calls.includes("manager") && calls.includes("repair") && calls.includes("ingress"));
});

test("Windows launch and --agent fall back for mismatched, unverified or unhealthy installations", async () => {
  for (const runtime of [
    { existed: false }, { config: { expose: true } }, { env: { DOCKER_HOST: "ssh://external.invalid" } },
    { running: false }, { image: "other" }, { managed: false }, { hash: "different" }, { network: "obsolete" },
    { core: "" }, { core: "obsolete" }, { missingCore: true }, { unsafeCore: true },
    { published: 8080 }, { bindings: [] }, { bindings: [{ HostIp: "0.0.0.0", HostPort: "3001" }] },
    { bindings: [{ HostIp: "127.0.0.1", HostPort: "3002" }] },
    { health: { version: "1.2.0" } }, { health: { deep: false } }, { health: { shallow: false } },
  ]) {
    // Stop at the first normal startup step, before it can make any changes.
    for (const agent of [false, true]) {
      const service = await start(runtime.env ?? {}, "manager", "ok", { ...healthy, ...runtime.health }, runtime, { agent });
      assert.equal(service.phase, "error");
      assert.equal(service.ready, undefined);
      assert.equal(service.calls.at(-1), "manager");
    }
  }
  const fallback = await start({}, null, "ok", healthy, { hash: "outdated" });
  assert.equal(fallback.phase, "ready");
  assert.ok(fallback.calls.includes("dokploy") && fallback.calls.includes("dashboard"));
});

test("deliberate recovery still runs manager, configuration, sign-in and dashboard checks on a healthy install", async () => {
  const { calls, logs, phase } = await start({ SWITCHYARD_RECOVERY: "1" }, null, "ok", healthy, {});
  assert.equal(phase, "ready");
  assert.deepEqual(calls, ["manager", "validate", "save", "dokploy", "sign-in", "save", "dashboard", "health"]);
  assert.match(logs.join("\n"), /Recovery mode.*Compose repairs.*HTTP log setup.*local ingress/);
  assert.doesNotMatch(logs.join("\n"), /fixture/);
});

test("normal startup and other values still run all enabled services", async () => {
  for (const env of [{}, { SWITCHYARD_RECOVERY: "0" }]) {
    const { calls, logs, phase } = await start(env);
    assert.equal(phase, "ready");
    assert.deepEqual(calls, ["container", "manager", "validate", "save", "dokploy", "sign-in", "save", "repair",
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
  assert.deepEqual(calls, ["container", "manager", "validate", "save", "dokploy", "sign-in", "save", "http-logs", "save", "dashboard", "health", "ingress"]);
  assert.doesNotMatch(logs.join("\n"), /Signed into Dokploy|fixture/);
});

test("a two-step challenge does not hide an unrelated health check failure", async () => {
  const { phase, ready } = await start({}, null, "two-factor", { shallow: true, deep: false, deepError: "connection refused" });
  assert.equal(phase, "error");
  assert.equal(ready, undefined);
});
