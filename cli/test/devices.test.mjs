import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const cookie = "session_canary".repeat(5);
const bearer = "sy_team_" + "t".repeat(43);
const code = "sy_pair_" + "a".repeat(32);
const admin = { SWITCHYARD_SESSION_COOKIE: cookie };
const team = { ...admin, SWITCHYARD_TEAM_TOKEN: bearer };
const deviceId = randomUUID();
const jobId = randomUUID();
const forbidden = /canary|sy_(?:team|pair|device)_|digest|prompt/i;
const job = { id: jobId, deviceId, projectId: "p", kind: "ai", label: "test", status: "running", createdAt: 1, prompt: "canary" };

async function dashboard(t) {
  const state = { calls: [], revoked: false, other: false };
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const input = raw ? JSON.parse(raw) : undefined;
    state.calls.push({ headers: req.headers, path: req.url, input });
    res.setHeader("Content-Type", "application/json");
    const send = value => res.end(JSON.stringify(value));
    if (state.revoked) return res.writeHead(403).end("canary diagnostic");
    if (req.url === "/api/ai/connections") return send({
      models: [{ name: "local", id: "test", hasKey: true, model: "small", url: "http://localhost:11434", kind: "ollama", key: "canary" }],
      projects: [], apiKey: "canary",
    });
    if (input?.action === "invite") return send(req.url === "/api/devices"
      ? { code, expiresAt: 6, canary: true } : { token: bearer, expiresAt: 5, canary: true });
    if (input?.action === "run") return send({ job, prompt: "canary" });
    if (input) return send({ ok: true, canary: true });
    if (req.url === "/api/team") return send({
      members: [{ name: "Agent", role: "viewer", id: "id", createdAt: 1, expiresAt: 2, projectId: "p", digest: "canary" }],
      audit: [], canary: true,
    });
    if (req.headers.authorization) return send({
      role: "operator", projectId: "p", jobs: [{ ...job, ...(state.other ? { projectId: "other" } : {}) }],
      devices: [{ name: "canary" }], audit: [{ actor: "canary" }],
    });
    return send({ devices: [], jobs: [job], projects: [{ projectId: "p", name: "Project" }], audit: [], canary: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  state.origin = "http://127.0.0.1:" + server.address().port;
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return state;
}
async function run(args, env, { input = "", denied = false, invite = false } = {}) {
  const child = spawn(process.execPath, [cli, ...args], {
    windowsHide: true, timeout: 15_000, env: { ...getDefaultEnvironment(), ...env },
  });
  let out = "", err = "";
  child.stdout.on("data", data => { out += data; });
  child.stderr.on("data", data => { err += data; });
  child.stdin.on("error", () => {});
  child.stdin.end(input);
  const [status, signal] = await once(child, "close");
  assert.equal(signal, null);
  assert.doesNotMatch(err, forbidden);
  assert.equal(status, denied ? 1 : 0, err);
  assert.doesNotMatch(out, invite ? /canary/ : forbidden);
  if (denied) return assert.equal(out, "");
  return JSON.parse(out);
}
function verifyRequests({ calls, origin }) {
  for (const { headers, path } of calls) {
    if (headers.authorization) {
      assert.equal(headers.authorization, "Bearer " + bearer);
      assert.equal(headers.cookie, undefined);
      assert.equal(headers.origin, undefined);
      assert.equal(path, "/api/devices");
    } else {
      assert.equal(headers.cookie, "switchyard_session=" + cookie);
      assert.equal(headers.origin, origin);
    }
  }
}

test("devices and team CLI issue grants only on request, project responses strip private fields and never fall back to admin", async t => {
  const state = await dashboard(t);
  const devices = ["devices", "--url", state.origin];
  const members = ["team", "--url", state.origin];
  const permissions = ["--roles", "host,pool", "--projects", "p"];
  assert.equal((await run([...devices, "list"], admin)).jobs[0].deviceId, deviceId);
  assert.deepEqual(await run([...devices, "invite"], admin, { invite: true }), { code, expiresAt: 6 });
  await run([...devices, "approve", deviceId, ...permissions, "--ttl-hours", "2"], admin);
  assert.deepEqual(state.calls.at(-1).input, { action: "approve", deviceId, roles: ["host", "pool"], projectIds: ["p"], ttlHours: 2 });
  await run([...devices, "configure", deviceId, ...permissions], admin);
  assert.equal(state.calls.at(-1).input.keepExpiry, true);
  await run([...devices, "configure", deviceId, ...permissions, "--permanent"], admin);
  assert.equal(state.calls.at(-1).input.keepExpiry, undefined);
  await run([...members, "list"], admin);
  assert.deepEqual(await run([...members, "invite", "--name", "Agent", "--project", "p"], admin, { invite: true }),
    { token: bearer, expiresAt: 5 });
  assert.deepEqual(state.calls.at(-1).input, { action: "invite", name: "Agent", projectId: "p", role: "viewer", ttlHours: 24 });
  const listed = await run([...devices, "list"], team);
  assert.equal(listed.jobs[0].deviceId, undefined);
  assert.equal(listed.devices, undefined);
  const result = await run([...devices, "run-ai", "test", "--project", "p"], team, { input: "canary input" });
  assert.equal(result.job.deviceId, undefined);
  assert.deepEqual(state.calls.at(-1).input, { action: "run", projectId: "p", task: { kind: "ai", model: "test", prompt: "canary input" } });
  const before = state.calls.length;
  await run(["devices", "list"], team, { denied: true });
  await run(["team", "list"], admin, { denied: true });
  await run([...devices, "list"], { ...team, SWITCHYARD_DASHBOARD_URL: "https://other.test" }, { denied: true });
  await run([...members, "list"], { ...admin, SWITCHYARD_DASHBOARD_URL: "https://other.test" }, { denied: true });
  await run([...members, "invite", "--project", "p", "--name", "sy_mcp_" + "b".repeat(43)], admin, { denied: true });
  await run([...devices, "invite"], team, { denied: true });
  await run([...members, "list"], team, { denied: true });
  await run([...devices, "list"], { ...admin, SWITCHYARD_TEAM_TOKEN: "" }, { denied: true });
  await run([...devices, "run-app", "foo", "--project", "p", "--port", "80", "--device", deviceId], team, { denied: true });
  await run(["mcp", "admin", "--url", state.origin], team, { denied: true });
  await run(["mcp", "team", "--url", state.origin], admin, { denied: true });
  await run(["mcp", "team", "--url", state.origin, "--role", "operator"], team, { denied: true });
  assert.equal(state.calls.length, before);
  await run(["devices", "list"], { ...team, SWITCHYARD_DASHBOARD_URL: state.origin });
  state.other = true;
  await run([...devices, "list"], team, { denied: true });
  assert.equal(state.calls.length, before + 2);
  verifyRequests(state);
});

test("bundled dashboard MCP isolates team and admin sessions, strips keys and enforces live revocation", async t => {
  const state = await dashboard(t);
  async function start(mode, env) {
    const transport = new StdioClientTransport({
      command: process.execPath, args: [cli, "mcp", mode, ...(env.SWITCHYARD_DASHBOARD_URL ? [] : ["--url", state.origin])],
      env: { ...env, SWITCHYARD_CONFIG: "/never-open-this-owner-config" }, stderr: "pipe",
    });
    let diagnostic = "";
    transport.stderr.on("data", chunk => { diagnostic += chunk; });
    const client = new Client({ name: "integration", version: "1" });
    t.after(async () => {
      await client.close();
      assert.doesNotMatch(diagnostic, forbidden);
    });
    await client.connect(transport);
    const { tools } = await client.listTools();
    const call = async (name, args = {}, denied = false) => {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(!!result.isError, denied, JSON.stringify(result));
      assert.doesNotMatch(JSON.stringify(result), forbidden);
      if (!denied) return JSON.parse(result.content[0].text);
    };
    return { call, names: tools.map(tool => tool.name).sort() };
  }
  const operator = await start("team", team);
  assert.deepEqual(operator.names, ["cancel_job", "get_access", "list_jobs", "run_ai", "run_app"]);
  assert.deepEqual(await operator.call("get_access"), { projectId: "p", role: "operator" });
  await operator.call("list_jobs");
  const input = { model: "test", prompt: "private-canary" };
  await operator.call("run_ai", { ...input, projectId: "other" }, true);
  await operator.call("run_ai", input);
  assert.deepEqual(state.calls.at(-1).input, { action: "run", projectId: "p", task: { kind: "ai", ...input } });
  assert.ok(state.calls.every(c => c.headers.authorization));
  const owner = await start("admin", { ...admin, SWITCHYARD_DASHBOARD_URL: state.origin });
  assert.ok(owner.names.includes("configure_device"));
  assert.ok(!owner.names.some(name => /invite|grant|deploy/.test(name)));
  assert.equal((await owner.call("list_ai")).models[0].hasKey, true);
  await owner.call("list_team");
  await owner.call("drain_device", { deviceId });
  assert.deepEqual(state.calls.at(-1).input, { action: "drain", deviceId });
  state.revoked = true;
  await operator.call("list_jobs", {}, true);
  await operator.call("cancel_job", { jobId }, true);
  await owner.call("get_access", {}, true);
  verifyRequests(state);
});
