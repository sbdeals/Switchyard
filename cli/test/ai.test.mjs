import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const token = "session_canary".repeat(6);
const key = "private-canary-key";
const id = "ai-" + "a".repeat(32);

function invoke(args, input = "", extra = {}) {
  return new Promise((resolve, reject) => {
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      SWITCHYARD_SESSION_COOKIE: token, ...extra,
    };
    const child = execFile(process.execPath, [cli, "ai", ...args], { env, timeout: 15_000 }, (error, stdout, stderr) => {
      if (error?.killed) return reject(new Error("CLI timed out"));
      resolve({ status: error?.code ?? 0, stdout, stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

test("AI commands use the dashboard session, project scope and write-only key", async t => {
  const requests = [];
  const server = createServer(async (req, res) => {
    let json = "";
    for await (const chunk of req) json += chunk;
    const body = JSON.parse(json);
    requests.push({ path: req.url, headers: req.headers, body });
    const saved = { ...body, hasKey: true, id };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(body.action === "connect" ? saved : { ok: true }));
  });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const remote = ["--url", origin];
  const url = "https://model.example.test/v1";
  const result = await invoke([...remote, "connect", url, "--key-stdin", "--name", "Desk", "--model", "chat", "--messages"], key + "\r\n");
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /canary/);
  assert.equal(JSON.parse(result.stdout).id, id);
  assert.deepEqual(requests[0].body, { action: "connect", kind: "messages", url, key, name: "Desk", model: "chat" });
  const chosen = await invoke([...remote, "use", id, "--project", "demo"]);
  assert.equal(chosen.status, 0, chosen.stderr);
  assert.deepEqual(requests[1].body, { action: "select", id, projectId: "demo" });
  for (const { headers, path } of requests) {
    assert.equal(path, "/api/ai/connections");
    assert.equal(headers.origin, origin);
    assert.equal(headers.cookie, "switchyard_session=" + token);
    assert.equal(headers.authorization, undefined);
  }
  const denied = await invoke([...remote, "use", id], "", { SWITCHYARD_TEAM_TOKEN: "sy_team_" + "b".repeat(43) });
  assert.notEqual(denied.status, 0);
  const missing = await invoke(["use", id]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /SWITCHYARD_DASHBOARD_URL/);
  const conflict = await invoke([...remote, "use", id], "", { SWITCHYARD_DASHBOARD_URL: "https://elsewhere.test" });
  assert.notEqual(conflict.status, 0);
  const pasted = await invoke([...remote, "connect", url, "--model", "chat", "--key-stdin"], "sy_mcp_" + "a".repeat(43));
  assert.notEqual(pasted.status, 0);
  assert.doesNotMatch(pasted.stdout + pasted.stderr, /sy_mcp_/);
  assert.equal(requests.length, 2);
  const configured = await invoke(["use", id], "", { SWITCHYARD_DASHBOARD_URL: origin });
  assert.equal(configured.status, 0, configured.stderr);
  assert.equal(requests.length, 3);
});

test("GGUF loading rejects other files before starting any process", async t => {
  const dir = await mkdtemp(join(tmpdir(), "switchyard-model-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const file = join(dir, "private-canary.gguf");
  await writeFile(file, Buffer.alloc(64));
  const result = await invoke(["load", file]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /readable, regular/);
  assert.doesNotMatch(result.stdout + result.stderr, /canary/);
});

test("GGUF loading binds a trusted local file to loopback without dashboard credentials",
  { skip: process.platform === "win32" }, async t => {
    const dir = await mkdtemp(join(tmpdir(), "switchyard-model-"));
    t.after(() => rm(dir, { force: true, recursive: true }));
    const file = join(dir, "test model.gguf");
    await writeFile(file, Buffer.concat([Buffer.from("GGUF"), Buffer.alloc(20)]));
    const log = join(dir, "called.json");
    await writeFile(join(dir, "llama-server"), `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({
  args: process.argv.slice(2), secrets: Object.keys(process.env).filter(k => /SWITCHYARD|KEY/.test(k))
}));
`, { mode: 0o700 });
    const result = await invoke(["load", file, "--port", "8111"], "", {
      PATH: dir + delimiter + process.env.PATH, OPENAI_API_KEY: "test-canary",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(await readFile(log, "utf8")), {
      args: ["--model", file, "--alias", "test-model", "--host", "127.0.0.1", "--port", "8111"],
      secrets: [],
    });
  });
