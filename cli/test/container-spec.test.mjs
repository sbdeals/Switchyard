import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { totalmem } from "node:os";
import test, { mock } from "node:test";

import {
  defaultConfig,
  ensureSwitchyard,
  metricsStoreUrl,
  renderContainer,
  sha256,
  UserError,
} from "../dist/lib.js";

test("ensureSwitchyard rejects invalid replacement ports before any Docker calls", async () => {
  const spawn = mock.method(childProcess, "spawn", () => {
    throw new Error("Unexpected Docker call");
  });
  syncBuiltinESMExports();
  try {
    for (const key of ["dokployPort", "dashboardPort", "localIngressHttpPort", "localIngressHttpsPort"]) {
      for (const value of [0, -1, 65536, "abc", 1.5, NaN, Infinity, null, "3001"]) {
        await assert.rejects(
          ensureSwitchyard({ ...defaultConfig(), [key]: value }, "1.0.0", () => {}),
          (err) => {
            assert.ok(err instanceof UserError);
            assert.ok(err.message.includes(key));
            assert.match(err.message, /integer between 1 and 65535/);
            return true;
          },
        );
      }
    }
    assert.equal(spawn.mock.callCount(), 0);
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
});

test("Desktop adds the Agent bridge at dashboard creation and migrates overlay-only installs", () => {
  const cfg = defaultConfig("docker-desktop");
  const desktop = renderContainer(cfg, "1.0.0");
  const linux = renderContainer({ ...cfg, platform: "linux" }, "1.0.0");
  const networks = ({ runArgs }) => runArgs.flatMap((arg, i) => arg === "--network" ? [runArgs[i + 1]] : []);
  assert.deepEqual(networks(linux), ["dokploy-network"]);
  assert.deepEqual(networks(desktop), ["dokploy-network", "name=switchyard-core,alias=switchyard"]);
  assert.ok(desktop.runArgs.includes("127.0.0.1:3001:3001"));
  assert.ok(desktop.runArgs.includes(`SWITCHYARD_COMPUTER_MEMORY=${totalmem()}`));
  assert.ok(!linux.runArgs.some((arg) => arg.startsWith("SWITCHYARD_COMPUTER_MEMORY=")));
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (zone) assert.ok(linux.runArgs.includes(`TZ=${zone}`));
  assert.notEqual(desktop.hash, linux.hash);
  assert.equal(desktop.hash, renderContainer(cfg, "1.0.0").hash);
});

test("only Colima maps both Mac model hostnames and recreates dashboards missing the mappings", () => {
  const cfg = defaultConfig("docker-desktop");
  const colima = renderContainer(cfg, "1.0.0", true);
  const desktop = renderContainer(cfg, "1.0.0");
  assert.ok(colima.runArgs.includes("SWITCHYARD_MODEL_HOST=host.lima.internal"));
  assert.deepEqual(colima.runArgs.filter(arg => arg.startsWith("--add-host")), [
    "--add-host=host.lima.internal:host-gateway",
    "--add-host=host.docker.internal:host-gateway",
  ]);
  // The previous Colima plan already set SWITCHYARD_MODEL_HOST but had no host mappings.
  assert.notEqual(colima.hash, "af1e1bab27622fa036708bc35e1d10920b4a69ad1b7c870bc91cb95c38085705");
  assert.equal(colima.hash, renderContainer(cfg, "1.0.0", true).hash);
  assert.notEqual(colima.hash, desktop.hash);
});

function assertNoColimaHosts(plan) {
  assert.deepEqual(plan.runArgs.filter(arg => /^(--add-host|SWITCHYARD_MODEL_HOST)(=|$)/.test(arg)), []);
  assert.ok(!Object.hasOwn(plan.runEnv, "SWITCHYARD_MODEL_HOST"));
}

test("Linux Swarm ignores the Colima flag and omits host mappings", () => {
  const cfg = defaultConfig("linux");
  const plan = renderContainer(cfg, "1.0.0", true);
  assertNoColimaHosts(plan);
  assert.deepEqual(plan, renderContainer(cfg, "1.0.0"));
});

test("Windows Electron and Mac Docker Desktop keep the original dashboard hash without Colima host mappings", () => {
  const cfg = defaultConfig("docker-desktop");
  const plan = renderContainer(cfg, "1.0.0", false);
  assertNoColimaHosts(plan);
  assert.deepEqual(plan, renderContainer(cfg, "1.0.0"));
  // Electron's runningDashboard must recognize the pre-Colima Desktop label.
  assert.equal(plan.hash, "632f5278c809f602dca730146d1a6c8105c2e0b18a4d0dc060caa3211b3efbbe");
});

test("only an enabled alternate Desktop ingress port changes Agent app links", () => {
  const cfg = { ...defaultConfig("docker-desktop"), localIngressHttpPort: 8282 };
  const off = renderContainer(cfg, "1.0.0");
  const on = renderContainer({ ...cfg, localIngress: true }, "1.0.0");
  assert.ok(off.runArgs.includes("SWITCHYARD_LOCAL_INGRESS=off"));
  assert.ok(!on.runArgs.includes("SWITCHYARD_LOCAL_INGRESS=off"));
  assert.ok(!renderContainer({ ...cfg, platform: "linux" }, "1.0.0").runArgs.includes("SWITCHYARD_LOCAL_INGRESS=off"));
  assert.notEqual(renderContainer({ ...cfg, localIngress: true, localIngressHttpPort: 80 }, "1.0.0").hash, off.hash);
  assert.ok(on.runArgs.includes("SWITCHYARD_APPS_PORT=8282"));
  assert.notEqual(on.hash, off.hash);
  for (const override of [{}, { localIngress: true, localIngressHttpPort: 80 }, { localIngress: true, platform: "linux" }]) {
    const plan = renderContainer({ ...cfg, ...override }, "1.0.0");
    assert.ok(!plan.runArgs.some((arg) => arg.startsWith("SWITCHYARD_APPS_PORT=")));
  }
});

test("optional dashboard credentials are included by name and rotate the fingerprint", () => {
  const cfg = defaultConfig("linux");
  const base = renderContainer(cfg, "1.0.0");
  for (const [key, env, value] of [
    ["dokployKey", "DOKPLOY_KEY", "key-fixture-only"],
    ["proxy", "SWITCHYARD_UPSTREAM_PROXY", "http://me:test@proxy.example.test:3128"],
  ]) {
    const plan = renderContainer({ ...cfg, [key]: value }, "1.0.0");
    assert.ok(!base.runArgs.includes(env));
    assert.notEqual(plan.hash, base.hash);
    assert.equal(plan.runArgs[plan.runArgs.indexOf(env) - 1], "-e");
    assert.ok(!plan.runArgs.join(" ").includes(value));
    assert.equal(plan.runEnv[env], value);
  }
});

test("hash is stable for identical config", () => {
  const a = renderContainer(defaultConfig("linux"), "1.0.0");
  const b = renderContainer(defaultConfig("linux"), "1.0.0");
  assert.equal(a.hash, b.hash);
  // Secret transport (runEnv) must not change the fingerprint; the data volume
  // mount and agent key location intentionally do (one recreate to attach it).
  assert.equal(a.hash, "1d3369f375dc9fe2eb65d53834153d40f876218c9c04de943c3f3f5527d36844");
});

test("hash changes when a container-relevant setting changes", () => {
  const cfg = defaultConfig("linux");
  const base = renderContainer(cfg, "1.0.0");
  assert.notEqual(base.hash, renderContainer({ ...cfg, dashboardPort: 3101 }, "1.0.0").hash);
  assert.notEqual(base.hash, renderContainer({ ...cfg, adminPassword: "pw" }, "1.0.0").hash);
  assert.notEqual(base.hash, renderContainer({ ...cfg, imageTag: "latest" }, "1.0.0").hash);
});

test("imageTag defaults to the CLI version and can be overridden", () => {
  const cfg = defaultConfig("linux");
  assert.equal(renderContainer(cfg, "9.9.9").image, "ghcr.io/sbdeals/switchyard:9.9.9");
  assert.equal(
    renderContainer({ ...cfg, imageTag: "latest" }, "9.9.9").image,
    "ghcr.io/sbdeals/switchyard:latest",
  );
});

test("expose switches the publish binding (and the hash)", () => {
  const cfg = defaultConfig("linux");
  const closed = renderContainer(cfg, "1.0.0");
  const open = renderContainer({ ...cfg, expose: true }, "1.0.0");
  assert.ok(closed.runArgs.includes("127.0.0.1:3001:3001"));
  assert.ok(open.runArgs.includes("0.0.0.0:3001:3001"));
  assert.notEqual(closed.hash, open.hash);
});

test("hostIp adds SWITCHYARD_HOST_IP and changes the hash; empty is a no-op", () => {
  const cfg = defaultConfig("linux");
  const base = renderContainer(cfg, "1.0.0");
  // Empty hostIp (the default) must not add the env or perturb the hash.
  assert.ok(!base.runArgs.some((a) => a.startsWith("SWITCHYARD_HOST_IP=")));
  const withIp = renderContainer({ ...cfg, hostIp: "203.0.113.10" }, "1.0.0");
  assert.ok(withIp.runArgs.includes("SWITCHYARD_HOST_IP=203.0.113.10"));
  assert.notEqual(base.hash, withIp.hash);
});

test("HTTP logs stay unmounted until provisioned, and opt-out removes the env and mount", () => {
  const cfg = defaultConfig("linux");
  const base = renderContainer(cfg, "1.0.0");
  assert.ok(!base.runArgs.some((arg) => arg.startsWith("SWITCHYARD_NETWORK_LOGS")));
  assert.ok(!base.runArgs.includes("--mount"));
  const disabled = renderContainer({ ...cfg, httpLogs: false, httpLogsSource: "/etc/dokploy/traefik/dynamic/switchyard-access/access.log" }, "1.0.0");
  assert.deepEqual(disabled, base);
});

test("HTTP logs use a read-only dedicated directory, with env and mount in a stable fingerprint", () => {
  const cfg = { ...defaultConfig("linux"), httpLogsSource: "/etc/dokploy/traefik/dynamic/switchyard-access/access.log" };
  const plan = renderContainer(cfg, "1.0.0");
  assert.ok(plan.runArgs.includes("SWITCHYARD_NETWORK_LOGS=1"));
  assert.ok(plan.runArgs.includes("SWITCHYARD_NETWORK_LOGS_PATH=/var/log/switchyard-traefik-access/access.log"));
  assert.equal(plan.runArgs[plan.runArgs.indexOf("--mount") + 1], "type=bind,source=/etc/dokploy/traefik/dynamic/switchyard-access,target=/var/log/switchyard-traefik-access,readonly");
  assert.ok(!plan.runArgs.some((arg) => arg.includes("source=/etc/dokploy/traefik/dynamic,")));
  assert.ok(!plan.runArgs.some((arg) => arg.includes("acme.json")));
  assert.equal(plan.hash, renderContainer(cfg, "1.0.0").hash);
  assert.notEqual(plan.hash, renderContainer(defaultConfig("linux"), "1.0.0").hash);
  assert.notEqual(plan.hash, renderContainer({ ...cfg, httpLogs: false }, "1.0.0").hash);
  assert.deepEqual(plan.runEnv, renderContainer(defaultConfig("linux"), "1.0.0").runEnv);
});

test("legacy HTTP logs mount only access.log, never the dynamic directory containing keys", () => {
  const cfg = { ...defaultConfig("linux"), httpLogsSource: "/etc/dokploy/traefik/dynamic/access.log" };
  const plan = renderContainer(cfg, "1.0.0");
  assert.equal(plan.runArgs[plan.runArgs.indexOf("--mount") + 1], "type=bind,source=/etc/dokploy/traefik/dynamic/access.log,target=/var/log/switchyard-traefik-access/access.log,readonly");
  assert.ok(plan.runArgs.includes("SWITCHYARD_NETWORK_LOGS=1"));
  assert.ok(!plan.runArgs.some((arg) => arg.includes("source=/etc/dokploy/traefik/dynamic,")));
  const dedicated = renderContainer({ ...cfg, httpLogsSource: "/etc/dokploy/traefik/dynamic/switchyard-access/access.log" }, "1.0.0");
  assert.notEqual(plan.hash, dedicated.hash);
  const desktop = renderContainer({ ...cfg, platform: "docker-desktop" }, "1.0.0");
  const proxy = renderContainer({ ...cfg, platform: "docker-desktop", localIngress: true }, "1.0.0");
  assert.notEqual(desktop.hash, proxy.hash);
  for (const { runArgs } of [desktop, proxy]) {
    assert.equal(plan.runArgs[plan.runArgs.indexOf("--mount") + 1], runArgs[runArgs.indexOf("--mount") + 1]);
    assert.ok(runArgs.includes("SWITCHYARD_NETWORK_LOGS=1"));
  }
});

test("replacing a legacy log file recreates its bind while dedicated directory hashes stay stable", () => {
  const cfg = { ...defaultConfig(), httpLogsSource: "/etc/dokploy/traefik/dynamic/access.log", httpLogsFileId: "1:123" };
  const first = renderContainer(cfg, "1.0.0");
  const replaced = renderContainer({ ...cfg, httpLogsFileId: "1:456" }, "1.0.0");
  assert.notEqual(first.hash, replaced.hash);
  const dedicated = { ...cfg, httpLogsSource: "/etc/dokploy/traefik/dynamic/switchyard-access/access.log" };
  assert.equal(renderContainer(dedicated, "1.0.0").hash, renderContainer({ ...dedicated, httpLogsFileId: "1:456" }, "1.0.0").hash);
  assert.equal(renderContainer({ ...cfg, httpLogs: false }, "1.0.0").hash, renderContainer(defaultConfig(), "1.0.0").hash);
});

test("HTTP logs reject arbitrary host paths or mount argument injection before Docker calls", async () => {
  const spawn = mock.method(childProcess, "spawn", () => {
    throw new Error("Unexpected Docker call");
  });
  syncBuiltinESMExports();
  try {
    for (const httpLogsSource of ["/etc", "/etc/dokploy/traefik/dynamic", "/etc/dokploy/traefik/dynamic/switchyard-access/access.log,readonly=false", "/etc/dokploy/traefik/dynamic/switchyard-access/access.log:/etc", "/etc/dokploy/traefik/dynamic/switchyard-access/../acme.json", null, []]) {
      for (const httpLogs of [true, false]) {
        const cfg = { ...defaultConfig(), httpLogsSource, httpLogs };
        assert.throws(() => renderContainer(cfg, "1.0.0"), /httpLogsSource/);
        await assert.rejects(ensureSwitchyard(cfg, "1.0.0", () => {}), /httpLogsSource/);
      }
    }
    assert.equal(spawn.mock.callCount(), 0);
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
});

test("assumeHttps adds its env only when enabled and leaves the default container spec unchanged", () => {
  const cfg = defaultConfig("linux");
  const base = renderContainer(cfg, "1.0.0");
  const legacy = { ...cfg };
  delete legacy.assumeHttps;
  assert.deepEqual(base, renderContainer(legacy, "1.0.0"));
  assert.deepEqual(base, renderContainer({ ...cfg, assumeHttps: false }, "1.0.0"));
  assert.ok(!base.runArgs.some((arg) => arg.startsWith("SWITCHYARD_ASSUME_HTTPS=")));
  const enabled = renderContainer({ ...cfg, assumeHttps: true }, "1.0.0");
  assert.ok(enabled.runArgs.includes("SWITCHYARD_ASSUME_HTTPS=1"));
  assert.equal(enabled.runArgs[enabled.runArgs.indexOf("SWITCHYARD_ASSUME_HTTPS=1") - 1], "-e");
  assert.notEqual(base.hash, enabled.hash);
  assert.deepEqual(base.runEnv, enabled.runEnv);
});

test("run args carry the BFF env and labels", () => {
  const cfg = { ...defaultConfig("linux"), adminEmail: "a@b.co", adminPassword: "pw" };
  const plan = renderContainer(cfg, "1.0.0");
  assert.ok(plan.runArgs.includes("DOKPLOY_EMAIL=a@b.co"));
  assert.ok(plan.runArgs.includes("DOKPLOY_PASSWORD"));
  assert.equal(plan.runEnv.DOKPLOY_PASSWORD, "pw");
  assert.ok(plan.runArgs.includes("DOKPLOY_URL=http://dokploy:3000"));
  assert.ok(plan.runArgs.includes(`switchyard.config-hash=${plan.hash}`));
  assert.equal(plan.runArgs.at(-1), plan.image);
});

test("dashboard data mount and agent key location are rendered and fingerprinted", () => {
  const plan = renderContainer(defaultConfig("linux"), "1.0.0");
  const values = (flag) => plan.runArgs.flatMap((arg, index) =>
    arg === flag ? [plan.runArgs[index + 1]] : [],
  );
  assert.deepEqual(values("-v"), [
    "/var/run/docker.sock:/var/run/docker.sock",
    "switchyard-data:/app/data",
  ]);
  assert.ok(values("-e").includes("SWITCHYARD_AGENT_KEY_FILE=/app/data/agent-key.json"));

  const env = Object.fromEntries(values("-e").filter((value) => !value.startsWith("TZ=")).map((entry) => {
    const separator = entry.indexOf("=");
    // Secrets are passed by name only; their values travel in runEnv.
    if (separator === -1) return [entry, plan.runEnv[entry]];
    return [entry.slice(0, separator), entry.slice(separator + 1)];
  }));
  const spec = {
    image: plan.image,
    network: values("--network")[0],
    publish: values("-p")[0],
    socket: values("-v")[0],
    data: values("-v")[1],
    env,
    restart: values("--restart")[0],
  };
  assert.equal(plan.hash, sha256(JSON.stringify(spec)));
  const { data, ...withoutData } = spec;
  assert.notEqual(plan.hash, sha256(JSON.stringify(withoutData)));
  const withoutKeyLocation = { ...spec, env: { ...env } };
  delete withoutKeyLocation.env.SWITCHYARD_AGENT_KEY_FILE;
  assert.notEqual(plan.hash, sha256(JSON.stringify(withoutKeyLocation)));
});

test("session secret is passed to the dashboard and folds into the hash", () => {
  const cfg = { ...defaultConfig("linux"), sessionSecret: "s3cr3t" };
  const plan = renderContainer(cfg, "1.0.0");
  assert.ok(plan.runArgs.includes("SWITCHYARD_SESSION_SECRET"));
  assert.equal(plan.runEnv.SWITCHYARD_SESSION_SECRET, "s3cr3t");
  // Changing the secret must change the fingerprint so `up` recreates.
  const other = renderContainer({ ...cfg, sessionSecret: "different" }, "1.0.0");
  assert.notEqual(plan.hash, other.hash);
});

test("metrics store URL is wired into the container env and the hash", () => {
  const cfg = defaultConfig("linux");
  // No password yet → empty URL, and the env var is present-but-empty.
  assert.equal(metricsStoreUrl(cfg), "");
  const noStore = renderContainer(cfg, "1.0.0");
  assert.ok(noStore.runArgs.includes("SWITCHYARD_STORE_URL"));
  assert.equal(noStore.runEnv.SWITCHYARD_STORE_URL, "");

  // With a password, the URL points at the store service by DNS and is hashed.
  const withPw = { ...cfg, storePassword: "s3cret" };
  const url = metricsStoreUrl(withPw);
  assert.match(url, /^postgresql:\/\/switchyard:s3cret@switchyard-metrics:5432\/switchyard$/);
  const plan = renderContainer(withPw, "1.0.0");
  assert.ok(plan.runArgs.includes("SWITCHYARD_STORE_URL"));
  assert.equal(plan.runEnv.SWITCHYARD_STORE_URL, url);
  assert.notEqual(noStore.hash, plan.hash);
});

test("disabling the store blanks the URL", () => {
  const cfg = { ...defaultConfig("linux"), store: false, storePassword: "s3cret" };
  assert.equal(metricsStoreUrl(cfg), "");
});
