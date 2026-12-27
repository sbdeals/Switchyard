import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import Docker from "dockerode";

test("standalone MCP disables Docker for a remote endpoint even without an explicit flag", async (t) => {
  process.env.DOKPLOY_URL = "https://dokploy.example.org";
  delete process.env.SWITCHYARD_MCP_DISABLE_DOCKER;
  const inspect = t.mock.method(Docker.prototype, "listContainers", async () => []);
  const { readMetrics, readContextLogs } = await import("../dist/docker.js?remote");
  await assert.rejects(readContextLogs("web"), /Docker access is disabled/);
  await assert.rejects(readMetrics("web"), /Docker access is disabled/);
  assert.equal(inspect.mock.callCount(), 0);
});

test("local logs require exact ownership, mask runtime and stored secrets, and cap bytes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-logs-"));
  const socket = process.platform === "win32" ? "//./pipe/" + basename(dir) : join(dir, "docker.sock");
  // docker-modem gives an inherited TCP host priority over an explicit socket.
  delete process.env.DOCKER_HOST;
  Object.assign(process.env, {
    DOKPLOY_EMAIL: "test@example.com", DOKPLOY_PASSWORD: "dokploy-private",
    DOKPLOY_URL: "http://localhost:3000", DOCKER_SOCKET: socket,
    SWITCHYARD_MCP_DISABLE_DOCKER: "0", DOKPLOY_API_KEY: "api-key-private",
  });
  const hits = [];
  const containers = [
    { Id: "conflict", Names: ["/web"], Labels: {
      "com.docker.swarm.service.name": "another", "com.docker.compose.project": "web",
    } },
    { Id: "wrong1", Names: ["/web-other"] },
    { Id: "wrong2", Names: ["/web"], Labels: { "com.docker.swarm.service.name": "another" } },
  ];
  const config = {
    Tty: true, Labels: { "com.docker.compose.project": "web" },
    Env: ["OPENAI_API_KEY=3498", "DB_PASSWORD=runtime-private", "ADMIN_PASSWORD=9637", "ARBITRARY=resolved-private"],
  };
  let logs = "ok\n\x1b[31mruntime-\x1b[0mprivate stored-private dokploy-private api-key-private 3498 9637\n" +
    "Authorization: Bearer header-private\n# switchyard:reference-source:v1:encoded-private\n";
  const server = createServer((req, res) => {
    const path = req.url.split("?")[0];
    hits.push(path);
    if (path === "/containers/right/logs") return res.end(logs);
    res.setHeader("Content-Type", "application/json");
    if (path === "/containers/json") return res.end(JSON.stringify(containers));
    if (path === "/containers/right/json") {
      return res.end(JSON.stringify({ Config: config }));
    }
    res.statusCode = 500;
    res.end(JSON.stringify({ message: "error-private" }));
  });
  t.after(() => {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(socket, resolve));
  const { readLogs } = await import("../dist/docker.js");
  assert.equal((await readLogs("web")).running, false);
  assert.deepEqual(hits, ["/containers/json"]);
  containers.push({ Id: "right", Names: ["/some-name"], Labels: { "com.docker.compose.project": "web" } });
  const result = await readLogs("web", 100, "ARBITRARY=stored-private");
  assert.equal(result.running, true);
  assert.match(result.lines.join("\n"), /ok/);
  assert.doesNotMatch(JSON.stringify(result), /private|3498|9637/);
  assert.ok(hits.includes("/containers/right/logs"));
  config.Labels["com.docker.stack.namespace"] = "other";
  await assert.rejects(readLogs("web"), /ownership/);
  assert.equal(hits.at(-1), "/containers/right/json");
  delete config.Labels["com.docker.stack.namespace"];
  config.Tty = false;
  const frame = (text, stream = 1) => {
    const header = Buffer.alloc(8);
    header[0] = stream;
    header.writeUInt32BE(Buffer.byteLength(text), 4);
    return Buffer.concat([header, Buffer.from(text)]);
  };
  logs = Buffer.concat([frame("resolved-"), frame("private\n"), frame("healthy\n", 2)]);
  const framed = await readLogs("web");
  assert.match(framed.lines.join("\n"), /healthy/);
  assert.doesNotMatch(JSON.stringify(framed), /private/);
  for (logs of [frame("private\n").subarray(0, -1), "private\n",
    Buffer.concat([frame("resolved-"), frame("private\n", 2)])]) {
    assert.deepEqual((await readLogs("web")).lines, []);
  }
  config.Tty = true;
  logs = "x".repeat(1024 * 1024 + 1);
  await assert.rejects(readLogs("web"), /exceeds/);

  const { TOOLS } = await import("../dist/tools.js");
  let serverId = "remote";
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).endsWith("sign-in/email")) return new Response(null, { headers: { "set-cookie": "session=session-private" } });
    if (String(url).endsWith("project.all")) return Response.json([{ projectId: "p", name: "P",
      environments: [{ name: "E", environmentId: "e", applications: [{ applicationId: "a" }] }],
    }]);
    return Response.json({ name: "web", appName: "web", serverId, buildSecrets: "ARG=build-private",
      password: "registry-private", databasePassword: "database-private" });
  });
  const before = hits.length;
  for (const tool of TOOLS.filter(({ name }) => ["get_metrics", "get_logs"].includes(name))) {
    for (serverId of ["remote", "", undefined]) {
      const result = await tool.handler({ service: "web" });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /remote/);
    }
  }
  assert.equal(hits.length, before);
  serverId = null;
  logs = "healthy\nsession-private resolved-private registry-private build-private database-private\n";
  const tail = await TOOLS.find(({ name }) => name === "get_logs").handler({ service: "web" });
  assert.match(tail.content[0].text, /healthy/);
  assert.doesNotMatch(JSON.stringify(tail), /private/);
  const error = await TOOLS.find(({ name }) => name === "get_metrics").handler({ service: "web" });
  assert.equal(error.isError, true);
  assert.doesNotMatch(JSON.stringify(error), /error-private/);
});
