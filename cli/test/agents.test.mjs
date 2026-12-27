import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const canary = /private-fixture/;
const win = process.platform === "win32";

// deferCleanup lets a test that leaves a child process running remove its home
// only after that child has exited. After hooks run in registration order, and on
// Windows a child's working directory cannot be removed (EBUSY); that failure
// would skip the later hook that stops the child, and node --test never exits.
function fixture(t, { deferCleanup = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), "switchyard-agent-"));
  const cleanup = () => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  if (!deferCleanup) t.after(cleanup);
  const config = join(home, "config.json");
  writeFileSync(config, JSON.stringify({ adminEmail: "user@example.test", adminPassword: "private-fixture-password",
    sessionSecret: "private-fixture-session", storePassword: "private-fixture-store" }));
  const env = {
    ...process.env,
    HOME: home, USERPROFILE: home, SWITCHYARD_CONFIG: config,
    PATH: home, DOKPLOY_PASSWORD: "private-fixture-env", OPENAI_API_KEY: "private-fixture-key",
    SWITCHYARD_SESSION_COOKIE: "private-fixture-dashboard-session".repeat(2),
    NO_COLOR: "1",
  };
  // Prevent the developer's actual Codex or npm from running, even on Windows.
  delete env.CODEX_HOME;
  for (const name of Object.keys(env)) if (name !== "PATH" && name.toUpperCase() === "PATH") delete env[name];
  function run(...args) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: home, env, encoding: "utf8", timeout: 10_000 });
    assert.ifError(result.error);
    assert.doesNotMatch(result.stdout + result.stderr, canary);
    return result;
  }
  function installFake(name = "codex") {
    const shim = join(home, name + ".cjs");
    writeFileSync(shim, `
      if (process.env.SWITCHYARD_SESSION_COOKIE) process.exit(91);
      const args = process.argv.slice(2);
      require("node:fs").appendFileSync("calls", JSON.stringify(args) + "\\n");
      if (args.length === 1 && args[0] === "--version") {
        console.log("codex-cli 0.177.4 private-fixture-diagnostic");
        console.error("private-fixture-probe");
      } else {
        process.exitCode = 17;
      }
    `);
    const command = `"${process.execPath}" "${shim}"`;
    writeFileSync(join(home, win ? name + ".cmd" : name),
      win ? `@echo off\r\n${command} %*\r\n` : `#!/bin/sh\nexec ${command} "$@"\n`, { mode: 0o755 });
    return () => readFileSync(join(home, "calls"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  }
  return { run, installFake, env, home, config, cleanup };
}

test("switchyard codex fails with an installation hint and never runs npm without a TTY", (t) => {
  const { run, installFake, home } = fixture(t);
  installFake("npm");
  const result = run("codex", "--model", "example");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Codex CLI not found.*npm install -g @openai\/codex/);
  assert.doesNotMatch(result.stderr, /\n +at /);
  assert.equal(existsSync(join(home, "calls")), false);
});

test("codex probes once, passes flags, spaces and option separators intact and propagates exit status", (t) => {
  const { run, installFake } = fixture(t);
  const calls = installFake();
  const args = ["--model", "example", "exec", "--", "review these files", "--version"];
  if (!win) args.push("$(echo unsafe) & test", 'literal "quotes"');
  assert.equal(run("codex", ...args).status, 17);
  assert.equal(run("codex", "--", "--help").status, 17);
  assert.deepEqual(calls(), [["--version"], args, ["--version"], ["--help"]]);
});

test("mcp help, missing and invalid client flags and missing Codex are actionable", (t) => {
  const { run, home } = fixture(t);
  assert.match(run("--help").stdout, /codex \[args\.\.\.\][^\n]*OpenAI Codex/);
  assert.match(run("mcp", "--help").stdout, /--client[\s\S]*--dry-run/);
  for (const args of [[], ["--client", "private-fixture-invalid"], ["serve", "--client", "codex"]]) {
    const result = run("mcp", ...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /codex\|claude\|cursor/);
  }
  const preview = run("mcp", "--client", "codex", "--dry-run");
  assert.equal(preview.status, 0);
  assert.match(preview.stdout, /npm install -g @openai\/codex/);
  assert.match(preview.stdout, /^codex mcp add switchyard -- switchyard mcp serve$/m);
  assert.match(preview.stdout, /\[mcp_servers\.switchyard\]/);
  assert.equal(existsSync(join(home, ".codex")), false);
});

test("the packaged CLI exposes each command once and scopes dry-run flags to the right group", (t) => {
  const { run } = fixture(t);
  const commands = run("--help").stdout.split("Commands:")[1];
  const names = [...commands.matchAll(/^  ([\w|-]+)\s/gm)].flatMap(([, name]) => name.split("|"));
  assert.deepEqual(names.sort(), [
    "up", "status", "blueprint", "deploy", "link", "variables", "backup", "dr", "down",
    "config", "local-ingress", "doctor", "logs", "open", "codex", "claude", "mcp", "help",
  ].sort());
  assert.match(run("blueprint", "--help").stdout, /validate[\s\S]*plan[\s\S]*apply/);
  const backup = run("backup", "--help").stdout;
  assert.match(backup, /schedules[\s\S]*rotations[\s\S]*pitr/);
  assert.equal(run("dr", "--help").stdout, backup);
  assert.match(run("dr", "pitr", "--help").stdout, /--dry-run/);
  assert.equal(run("dr", "pitr").status, 1);
  assert.equal(run("backup", "schedules", "--dry-run").status, 1);
  assert.equal(run("blueprint", "apply", "--dry-run").status, 1);
  assert.equal(run("mcp", "--client", "cursor", "--dry-run").status, 0);
});

test("argument errors never print misplaced credentials in commands, flags or values", (t) => {
  const { run } = fixture(t);
  const value = "private-fixture-token";
  for (const args of [
    [value], ["mcp", "--cookie=" + value], ["blueprint", "apply", "--token=" + value],
    ["dr", "pitr", "--cookie=" + value], ["deploy", "--builder", value], ["up", "--dashboard-port", value],
    ["config", value], ["config", "get", value], ["config", "set", "httpLogs", value],
    ["config", "set", "dashboardPort", value],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--help|--dry-run|port number|Unknown config|must be/);
  }
});

test("Codex setup honors CODEX_HOME, previews safely and avoids rewriting a converged config", (t) => {
  const { run, installFake, env, home } = fixture(t);
  const calls = installFake();
  env.CODEX_HOME = join(home, "custom codex");
  mkdirSync(env.CODEX_HOME);
  const path = join(env.CODEX_HOME, "config.toml");
  const before = '# settings\n[mcp_servers.switchyard.env]\nMY_TOKEN = "private-fixture-token"\n';
  writeFileSync(path, before);
  const args = ["mcp", "--client", "codex"];
  assert.equal(run(...args, "--print").status, 0);
  assert.equal(readFileSync(path, "utf8"), before);
  const first = run(...args);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Codex 0.177.4/);
  assert.match(first.stdout, /^codex mcp add switchyard -- switchyard mcp serve$/m);
  const result = readFileSync(path, "utf8");
  assert.equal(result, before + '\n[mcp_servers.switchyard]\ncommand = "switchyard"\nargs = ["mcp", "serve"]\n');
  const stat = statSync(path);
  if (!win) assert.equal(stat.mode & 0o777, 0o600);
  assert.match(run(...args).stdout, /Already configured/);
  assert.equal(statSync(path).mtimeMs, stat.mtimeMs);
  assert.equal(readFileSync(path, "utf8"), result);
  assert.deepEqual(calls(), Array(3).fill(["--version"]));
});

test("malformed Codex files are left intact and parser diagnostics never reveal their contents", (t) => {
  const { run, home } = fixture(t);
  mkdirSync(join(home, ".codex"));
  const path = join(home, ".codex", "config.toml");
  const bad = 'token = "private-fixture-broken';
  writeFileSync(path, bad);
  const result = run("mcp", "--client", "codex");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /invalid TOML/);
  assert.equal(readFileSync(path, "utf8"), bad);
});

for (const [client, name] of [["claude", ".mcp.json"], ["cursor", ".cursor/mcp.json"]]) {
  test(`mcp --client ${client} writes only the intended JSON client file`, (t) => {
    const { run, home } = fixture(t);
    const path = join(home, name);
    const args = ["mcp", "--client", client];
    assert.equal(run(...args, "--dry-run").status, 0);
    assert.equal(existsSync(path), false);
    assert.equal(run(...args).status, 0);
    const text = readFileSync(path, "utf8");
    assert.deepEqual(JSON.parse(text), { mcpServers: { switchyard: { command: "switchyard", args: ["mcp", "serve"] } } });
    assert.match(run(...args).stdout, /Already configured/);
    assert.equal(readFileSync(path, "utf8"), text);
  });
}

test("mcp serve discovers tools and authenticates only against the saved endpoint over stdio", async (t) => {
  const { home, config, cleanup } = fixture(t, { deferCleanup: true });
  const requests = [];
  let projects = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, origin: req.headers.origin, body, cookie: req.headers.cookie });
    res.setHeader("set-cookie", "session=private-fixture-cookie");
    res.end(JSON.stringify(projects));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = "http://127.0.0.1:" + server.address().port;
  const account = { adminEmail: "user@example.test", adminPassword: "private-fixture-password", dokployUrl: endpoint + "/dokploy" };
  writeFileSync(config, JSON.stringify(account));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, "mcp", "serve"],
    cwd: home,
    env: { SWITCHYARD_CONFIG: config, DOKPLOY_ORIGIN: "http://127.0.0.1:1", DOKPLOY_URL: "http://127.0.0.1:1" },
    stderr: "pipe",
  });
  let diagnostics = "";
  transport.stderr.on("data", (chunk) => { diagnostics += chunk; });
  const client = new Client({ name: "switchyard-test", version: "1.0" });
  t.after(async () => {
    try {
      await client.close();
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      cleanup();
    }
  });
  await client.connect(transport);
  const listing = await client.listTools();
  assert.equal(listing.tools.length, 20);
  assert.equal(new Set(listing.tools.map(({ name }) => name)).size, 20);
  for (const name of ["get_runtime", "get_service_diagnostics"]) {
    const tool = listing.tools.find(t => t.name === name);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.deepEqual(Object.keys(tool.inputSchema.properties), ["service"]);
    assert.deepEqual(tool.inputSchema.required, ["service"]);
  }
  assert.ok(listing.tools.every(({ inputSchema }) => inputSchema.additionalProperties === false));
  assert.ok(listing.tools.some(({ name }) => name === "apply_blueprint"));
  const graphTool = listing.tools.find(({ name }) => name === "get_project_context_graph");
  assert.equal(graphTool.annotations.readOnlyHint, true);
  assert.deepEqual(graphTool.inputSchema.required, ["projectId"]);
  const invalid = await client.callTool({
    name: graphTool.name, arguments: { projectId: "shop", "private-fixture-extra": "private-fixture-value" },
  });
  assert.equal(invalid.isError, true);
  const preview = await client.callTool({ name: "plan_blueprint", arguments: { blueprint: {
    version: 1, name: "Gateway", description: "Web app for testing",
    services: [{ id: "web", name: "web", source: { type: "docker", image: "nginx:alpine" }, port: 80 }],
  } } });
  assert.equal(JSON.parse(preview.content[0].text).plan.resources[0].id, "web");
  assert.equal(requests.length, 0);
  const response = await client.callTool({ name: "list_projects", arguments: {} });
  assert.equal(response.content[0].text, "[]");
  assert.deepEqual(requests.map((r) => r.url), ["/dokploy/api/auth/sign-in/email", "/dokploy/api/project.all"]);
  assert.equal(requests[0].origin, endpoint);
  assert.deepEqual(JSON.parse(requests[0].body), { email: account.adminEmail, password: account.adminPassword });
  assert.equal(requests[1].cookie, "session=private-fixture-cookie");
  projects = [{
    projectId: "shop", name: "Shop", env: "TOKEN=private-fixture-project",
    environments: [{ environmentId: "live", name: "Production", env: "API_KEY=private-fixture-env" }],
  }];
  const scope = { projectId: "shop", environmentId: "live" };
  const graph = await client.callTool({ name: graphTool.name, arguments: scope });
  assert.deepEqual(JSON.parse(graph.content[0].text).scope, scope);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].url, "/dokploy/api/project.all");
  assert.equal(requests[2].cookie, "session=private-fixture-cookie");
  assert.doesNotMatch(diagnostics + JSON.stringify([listing, response, invalid, graph]), canary);
});

test("mcp serve --read-only exposes only inspection tools and blocks mixed-mode operations", async (t) => {
  const { home, config, cleanup } = fixture(t, { deferCleanup: true });
  // Nothing here should reach the user's local control plane, even on failure.
  writeFileSync(config, JSON.stringify({
    adminEmail: "user@example.test", adminPassword: "private-fixture-password", dokployUrl: "http://127.0.0.1:1",
  }));
  const transport = new StdioClientTransport({
    command: process.execPath, args: [cli, "mcp", "serve", "--read-only"],
    cwd: home, env: { SWITCHYARD_CONFIG: config }, stderr: "pipe",
  });
  const client = new Client({ name: "viewer-test", version: "1" });
  t.after(async () => { try { await client.close(); } finally { cleanup(); } });
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 9);
  assert.ok(tools.some(t => t.name === "get_runtime"));
  assert.ok(!tools.some(t => t.name === "get_service_diagnostics"));
  assert.ok(tools.every(t => t.annotations.readOnlyHint));
  assert.deepEqual(JSON.parse((await client.callTool({ name: "get_access", arguments: {} })).content[0].text),
    { role: "viewer", scope: "configured-account", expiresAt: null, serviceActions: [] });
  for (const [name, args] of [
    ["manage_env", { service: "web", mode: "replace", env: "KEY=private-fixture-input" }],
    ["get_project_context_graph", { projectId: "p", includeLogs: true }],
    ["service_action", { service: "app", action: "start" }],
    ["service_action", { service: "app", action: "restart" }],
    ["get_service_diagnostics", { service: "app" }],
    ["get_logs", { service: "web" }],
  ]) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /private-fixture|Cannot reach Dokploy/);
  }
});

test("mcp serve rejects malformed credentials without logging the values", (t) => {
  const { run, config } = fixture(t);
  for (const adminPassword of [null, ["private-fixture"], "private-fixture\0value"]) {
    writeFileSync(config, JSON.stringify({ adminEmail: "user@example.com", adminPassword }));
    const result = run("mcp", "serve");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid Dokploy credentials/);
    assert.equal(result.stdout, "");
  }
});

test("the shared Claude version probe suppresses shim diagnostics and passes options unchanged", (t) => {
  const { run, installFake } = fixture(t);
  const calls = installFake("claude");
  assert.equal(run("claude", "--model", "example").status, 17);
  assert.deepEqual(calls(), [["--version"], ["--model", "example"]]);
});
