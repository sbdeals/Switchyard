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

import { defaultConfig, deployDirectory, deployRouting, readyLocalUrl, renderContainer } from "../dist/lib.js";

const desktop = defaultConfig("docker-desktop");
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

async function folder(t) {
  const path = await mkdtemp(join(tmpdir(), "local-app-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  await writeFile(join(path, "index.html"), "<h1>Offline page</h1>");
  return path;
}

async function listen(t, handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  return server.address().port;
}

test("only local routing affects desktop links, even with a stale skipTraefik flag", () => {
  const stale = { ...desktop, skipTraefik: false };
  assert.equal(deployRouting(stale).localOnly, true);
  assert.ok(renderContainer(stale, "1").runArgs.includes("SWITCHYARD_LOCAL_HTTP_PORT=0"));
  assert.deepEqual(deployRouting({ ...desktop, dokployUrl: "https://remote.example.test" }), { autoDomain: true });
  assert.deepEqual(deployRouting(defaultConfig("linux")), { autoDomain: true });
  const cfg = { ...desktop, localIngress: true, localIngressHttpPort: 9085 };
  assert.equal(deployRouting(cfg).autoDomain, false);
  assert.equal(deployRouting(cfg).localPort, 9085);
  assert.ok(renderContainer(cfg, "1").runArgs.includes("SWITCHYARD_LOCAL_HTTP_PORT=9085"));
  assert.ok(renderContainer(desktop, "1").runArgs.includes("SWITCHYARD_LOCAL_HTTP_PORT=0"));
});

test("a disabled desktop proxy fails before sign-in, upload or domain generation", async t => {
  const dir = await folder(t);
  const config = join(dir, "config.json");
  await writeFile(config, JSON.stringify(desktop));
  await assert.rejects(promisify(execFile)(process.execPath, [cli, "deploy", dir, "--domain"], {
    env: { ...process.env, SWITCHYARD_CONFIG: config },
  }), error => {
    assert.match(error.stderr, /No files uploaded.*local-ingress up/);
    assert.doesNotMatch(error.stdout, /URL:|sslip\.io/);
    return true;
  });
});

test("an explicit remote engine cannot change the local proxy or restart the dashboard", async t => {
  const dir = await folder(t);
  const config = join(dir, "config.json");
  await writeFile(config, JSON.stringify(desktop));
  await assert.rejects(promisify(execFile)(process.execPath, [cli, "local-ingress", "up"], {
    env: { ...process.env, SWITCHYARD_CONFIG: config, DOCKER_CONTEXT: "", DOCKER_HOST: "ssh://remote.invalid" },
  }), /not local/);
});

test("a catch-all HTTP server, redirect, disabled route and untrusted host cannot pass a local link check", async t => {
  const calls = [];
  const port = await listen(t, (req, res) => {
    calls.push(req.headers.host);
    if (calls.length === 1) return res.end("wrong app");
    if (req.headers.host.startsWith("app.")) res.writeHead(302, { location: "/other" });
    else res.writeHead(404);
    res.end();
  });
  for (const route of [{host:"app.localhost", enabled:false}, {host:"app.localhost", path:"/admin"},
    {host:"app.localhost", https:true}, {host:"app.localhost.example"}, {host:"app.localhost\r\nInjected: true"}]) {
    assert.equal(await readyLocalUrl(route, port, 1), undefined);
  }
  assert.equal(calls.length, 0);
  for (let n=0;n<2;n++) assert.equal(await readyLocalUrl({host:"app.localhost"}, port, 1), undefined);
  assert.equal(calls.length, 3);
});

for (const placement of ["local", "remote", "moved", "unknown"]) {
  test("deploy --domain verifies the selected application and separates the browser and container ports: " + placement, async t => {
    const dir = await folder(t);
    let route, uploaded = false;
    const logs = [];
    const browserPort = await listen(t, (req, res) => {
      assert.equal(req.headers.authorization, undefined);
      assert.equal(req.headers.cookie, undefined);
      if (route && req.headers.host === route.host + ":" + browserPort) return res.end("Offline page");
      res.writeHead(404).end();
    });
    const app = { name: "web", applicationId: "app", serverId: null, buildType: "static", env: "", buildArgs: null, buildSecrets: null, createEnvFile: false,
      domains: [{host:"stale.192.0.2.1.sslip.io",https:true,port:80}] };
    const client = {
      async upload() { uploaded = true; },
      async request(path, init) {
        const action = path.split("?")[0];
        if (action === "project.all") return [{name:"demo",projectId:"demo",environments:[{
          name:"production", environmentId:"prod", applications:[app],
        }]}];
        if (action === "application.one") return { ...app, serverId: placement === "unknown" ? undefined :
          placement === "remote" || (placement === "moved" && uploaded) ? "other" : null };
        if (action === "deployment.all") return uploaded ? [{deploymentId:"d",status:"done"}] : [];
        if (action === "deployment.readLogs") return "";
        if (action === "application.saveEnvironment") return {};
        if (action === "domain.create") { route = init.body; return {}; }
        throw new Error("Unexpected API call " + action);
      },
    };
    const command = deployDirectory(dir, { domain:true, service:"web", project:"demo" }, client, {
      ...deployRouting({ ...desktop, localIngress:true, localIngressHttpPort:browserPort }), log: line => logs.push(line),
    });
    if (placement === "remote" || placement === "unknown") {
      await assert.rejects(command, /Cannot confirm/);
      assert.equal(uploaded, false);
    } else await command;
    if (placement === "local") {
      assert.match(route.host, /^web-[a-z0-9]+\.localhost$/);
      assert.deepEqual(route, { applicationId:"app", host:route.host, port:80, https:false, certificateType:"none" });
      assert.ok(logs.includes("URL: http://" + route.host + ":" + browserPort));
    } else assert.equal(route, undefined);
    assert.ok(!logs.some(line => line.startsWith("URL: https://")));
  });
}
