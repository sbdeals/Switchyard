import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { Agent, createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import Docker from "dockerode";

test("remote MCP mode never reads or scales a local service with the same name", async (t) => {
  const previous = process.env.SWITCHYARD_MCP_DISABLE_DOCKER;
  t.after(() => {
    if (previous === undefined) delete process.env.SWITCHYARD_MCP_DISABLE_DOCKER;
    else process.env.SWITCHYARD_MCP_DISABLE_DOCKER = previous;
  });
  process.env.SWITCHYARD_MCP_DISABLE_DOCKER = "1";
  const inspect = t.mock.method(Docker.prototype, "listContainers", async () => []);
  const scale = t.mock.method(Docker.prototype, "getService", () => ({}));
  const { readContextLogs, readLogs, readMetrics, scaleService } = await import("../dist/docker.js?remote");
  await assert.rejects(readContextLogs("web"), /Local Docker access is disabled/);
  await assert.rejects(readLogs("web"), /Local Docker access is disabled/);
  await assert.rejects(readMetrics("web"), /Local Docker access is disabled/);
  await assert.rejects(scaleService("web", 3), /Local Docker access is disabled/);
  assert.equal(inspect.mock.callCount(), 0);
  assert.equal(scale.mock.callCount(), 0);
});

test("starting an app starts all its copies, because Dokploy starts one", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "switchyard-docker-"));
  const updates = [];
  const spec = { Name: "web-abc", TaskTemplate: { ContainerSpec: { Image: "nginx" } }, Mode: { Replicated: { Replicas: 1 } } };
  const docker = createServer((request, response) => {
    let body = "";
    request.on("data", (part) => { body += part; }).on("end", () => {
      response.setHeader("Content-Type", "application/json");
      response.setHeader("Connection", "close");
      if (request.method === "POST") updates.push([request.url, JSON.parse(body)]);
      response.end(JSON.stringify(request.method === "POST" ? {} : { Version: { Index: 7 }, Spec: spec }));
    });
  });
  t.after(() => {
    docker.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const path = process.platform === "win32" ? "//./pipe/" + basename(folder) : join(folder, "docker.sock");
  // docker-modem gives an inherited TCP host priority over an explicit socket.
  delete process.env.DOCKER_HOST;
  let online = true;
  try {
    await new Promise((resolve, reject) => docker.once("error", reject).listen(path, resolve));
  } catch (error) {
    if (error.code !== "EPERM") throw error;
    // In sandboxes without socket binding, run the same HTTP exchange over
    // an in-memory connection. Dockerode still constructs the entire request.
    const { duplexPair } = await import("node:stream");
    t.mock.method(Agent.prototype, "createConnection", (options) => {
      assert.equal(options.socketPath, path);
      if (!online) throw new Error("Docker offline");
      const [client, server] = duplexPair();
      docker.emit("connection", server);
      return client;
    });
  }
  Object.assign(process.env, {
    DOKPLOY_URL: "http://localhost:3000", DOKPLOY_EMAIL: "test@example.com", DOKPLOY_PASSWORD: "test-password",
    DOCKER_SOCKET: path, SWITCHYARD_MCP_DISABLE_DOCKER: "0",
  });
  const app = { appName: "web-abc", replicas: 1, serverId: null };
  t.mock.method(globalThis, "fetch", async (url) => (String(url).endsWith("/sign-in/email")
    ? new Response("{}", { headers: { "set-cookie": "session=test-session" } })
    : Response.json(String(url).includes("application.one") ? app : {})));

  const { serviceAction } = await import("../dist/dokploy.js");
  const act = (action) => serviceAction({ kind: "application", id: "app-1" }, action);
  await act("start");
  app.replicas = 3;
  await act("stop");
  await act("deploy");
  for (app.serverId of ["remote", "", undefined]) await act("start");
  assert.deepEqual(updates, []);
  app.serverId = null;
  await act("start");
  assert.deepEqual(updates, [["/services/web-abc/update?version=7", { ...spec, Mode: { Replicated: { Replicas: 3 } } }]]);

  // The app runs already, so a missing Docker isn't a failed start.
  online = false;
  docker.close();
  docker.closeAllConnections();
  await act("start");
  assert.equal(updates.length, 1);
});

test("invalid names and Docker ID prefix matches cannot scale unrelated services", async (t) => {
  process.env.DOKPLOY_URL = "http://localhost:3000";
  delete process.env.SWITCHYARD_MCP_DISABLE_DOCKER;
  const { scaleService } = await import("../dist/docker.js?safe-scaling");
  const updates = t.mock.fn();
  const get = t.mock.method(Docker.prototype, "getService", () => ({
    inspect: async () => ({ Spec: { Name: "different", Mode: { Replicated: { Replicas: 1 } } } }),
    update: updates,
  }));
  await assert.rejects(scaleService("bad/name", 3), /Invalid Docker service name/);
  assert.equal(get.mock.callCount(), 0);
  await scaleService("abc123", 3);
  assert.equal(get.mock.callCount(), 1);
  assert.equal(updates.mock.callCount(), 0);
});
