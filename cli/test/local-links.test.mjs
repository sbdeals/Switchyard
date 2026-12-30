import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { defaultConfig, deployDirectory, deployRouting, readyLocalUrl } from "../dist/lib.js";

const desktop = defaultConfig("docker-desktop");
const linux = defaultConfig("linux");

async function folder(t) {
  const dir = await mkdtemp(join(tmpdir(), "local-app-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "Dockerfile"), "FROM scratch\nEXPOSE 8123\n");
  return dir;
}

async function listen(t, handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  return server.address().port;
}

test("Linux Swarm keeps Traefik auto-domains and never selects Desktop link printing", () => {
  assert.deepEqual(deployRouting(linux), { autoDomain: true });
  assert.deepEqual(deployRouting({ ...linux, localIngress: true }), { autoDomain: true });
  for (const localIngress of [false, true]) {
    assert.deepEqual(deployRouting({ ...linux, skipTraefik: true, localIngress }), { autoDomain: false });
  }
});

test("Desktop routing respects the selected endpoint, proxy and configured port", () => {
  assert.equal(deployRouting({ ...desktop, skipTraefik: false }).localOnly, true);
  assert.equal(deployRouting(desktop).localPort, undefined);
  assert.equal(deployRouting({ ...desktop, localIngress: true }).localPort, 8080);
  assert.deepEqual(deployRouting({ ...desktop, localIngress: true, dokployUrl: "https://remote.example.test" }), { autoDomain: true });
});

test("deploy --domain with local ingress off stops before sign-in or upload", async (t) => {
  const dir = await folder(t);
  const config = join(dir, "config.json");
  const dokployPort = await listen(t, () => assert.fail("Unexpected Dokploy request"));
  await writeFile(config, JSON.stringify({ ...desktop, dokployPort }));
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  await assert.rejects(promisify(execFile)(process.execPath, [cli, "deploy", dir, "--domain"], {
    env: { ...process.env, SWITCHYARD_CONFIG: config },
  }), /No files uploaded.*local-ingress up/);
});

test("the local link probe rejects catch-all servers and never follows a redirect to 443", async (t) => {
  const calls = [];
  const port = await listen(t, (req, res) => {
    calls.push(req.headers.host);
    if (calls.length === 1) return res.end("wrong app");
    if (req.headers.host === `app.localhost:${port}`) res.writeHead(301, { Location: "https://app.localhost:443/" });
    else res.writeHead(404);
    res.end();
  });
  for (const route of [
    { host: "app.localhost", enabled: false }, { host: "app.localhost", path: "/admin" },
    { host: "app.localhost", https: true }, { host: "app.localhost.example" },
    { host: "app.localhost\r\nInjected: true" }, { host: "user@app.localhost" },
  ]) {
    assert.equal(await readyLocalUrl(route, port, 0), undefined);
  }
  assert.equal(calls.length, 0);
  assert.equal(await readyLocalUrl({ host: "app.localhost" }, port, 0), undefined);
  assert.equal(calls.length, 1);
  assert.equal(await readyLocalUrl({ host: "app.localhost" }, port, 0), undefined);
  assert.equal(calls.length, 3);
});

for (const [scenario, options] of [
  ["a new local app", { create: true, attached: true }],
  ["--no-domain", { create: true, domain: false }],
  ["an exposed proxy", { create: true, expose: true }],
  ["a private app", {}],
  ["an old HTTPS address", { stale: true, domain: true, attached: true }],
  ["an existing local route", { reuse: true, domain: true }],
  ["a detached deploy", { create: true, detach: true, attached: true }],
  ["an unknown server", { server: "unknown", domain: true }],
  ["a remote server", { server: "remote", domain: true }],
  ["an app that moved during deployment", { server: "moved", domain: true }],
]) {
  test(`local deploy handles ${scenario}`, async (t) => {
    const dir = await folder(t);
    const logs = [];
    const created = [];
    const unexpected = [];
    let uploaded = false;
    let served = false;
    const existing = { host: "old.localhost", https: false, path: "/", port: 8123 };
    const browserPort = await listen(t, (req, res) => {
      assert.equal(req.url, "/");
      assert.equal(req.headers.authorization, undefined);
      assert.equal(req.headers.cookie, undefined);
      const route = options.reuse ? existing : created[0];
      if (route && req.headers.host === `${route.host}:${browserPort}`) {
        served = true;
        return res.end("hello");
      }
      res.writeHead(404).end();
    });
    const app = {
      name: "web", applicationId: "app", env: "", buildArgs: null, buildSecrets: null, createEnvFile: false,
      domains: options.reuse ? [existing] : options.stale ? [{ host: "stale.192.0.2.1.sslip.io", https: true, port: 8123 }] : [],
    };
    const client = {
      async upload() { uploaded = true; },
      async request(path, init) {
        const action = path.split("?")[0];
        if (action === "project.all") return [{ name: "demo", projectId: "demo", environments: [
          { name: "production", environmentId: "prod", applications: options.create ? [] : [app] },
        ] }];
        if (action === "application.create") return app;
        if (action === "application.one") {
          const remote = options.server === "remote" || (options.server === "moved" && uploaded);
          return { ...app, serverId: options.server === "unknown" ? undefined : remote ? "other" : null };
        }
        if (action === "deployment.all") return uploaded ? [{ deploymentId: "d", status: "done" }] : [];
        if (action === "deployment.readLogs") return "";
        if (action === "application.saveEnvironment" || action === "application.update") return {};
        if (action === "domain.create") { created.push(init.body); return {}; }
        unexpected.push(action);
        throw new Error("Unexpected API call " + action);
      },
    };
    const command = deployDirectory(dir, {
      domain: options.domain, detach: options.detach, service: "web", project: "demo",
    }, client, {
      ...deployRouting({ ...desktop, expose: !!options.expose, localIngress: true, localIngressHttpPort: browserPort }),
      log: (line) => logs.push(line),
    });
    if (["remote", "unknown"].includes(options.server)) {
      await assert.rejects(command, /Cannot confirm/);
      assert.equal(uploaded, false);
    } else {
      await command;
      assert.equal(uploaded, true);
    }
    assert.deepEqual(unexpected, []);
    assert.equal(created.length, options.attached ? 1 : 0);
    if (options.attached) {
      const { host } = created[0];
      assert.match(host, /^web-[a-z0-9]+\.localhost$/);
      assert.deepEqual(created[0], { applicationId: "app", host, port: 8123, https: false, certificateType: "none" });
    }
    const route = options.reuse ? existing : created[0];
    const expected = !!route && !options.detach;
    assert.equal(served, expected);
    assert.deepEqual(logs.filter((line) => line.includes("://")), expected ? [`URL: http://${route.host}:${browserPort}`] : []);
  });
}
