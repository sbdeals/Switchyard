import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { Agent, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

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
  const path = join(folder, "docker.sock");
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
    DOKPLOY_URL: "http://dokploy.test", DOKPLOY_EMAIL: "test@example.com", DOKPLOY_PASSWORD: "test-password",
    DOCKER_SOCKET: path,
  });
  const app = { appName: "web-abc", replicas: 1 };
  t.mock.method(globalThis, "fetch", async (url) => (String(url).endsWith("/sign-in/email")
    ? new Response("{}", { headers: { "set-cookie": "session=test-session" } })
    : Response.json(String(url).includes("application.one") ? app : {})));

  const { serviceAction } = await import("../dist/dokploy.js");
  const act = (action) => serviceAction({ kind: "application", id: "app-1" }, action);
  await act("start");
  app.replicas = 3;
  await act("stop");
  await act("deploy");
  assert.deepEqual(updates, []);
  await act("start");
  assert.deepEqual(updates, [["/services/web-abc/update?version=7", { ...spec, Mode: { Replicated: { Replicas: 3 } } }]]);

  // The app runs already, so a missing Docker isn't a failed start.
  online = false;
  docker.close();
  docker.closeAllConnections();
  await act("start");
  assert.equal(updates.length, 1);
});
