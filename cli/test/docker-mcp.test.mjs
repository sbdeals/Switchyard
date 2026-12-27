import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { mergeCodexConfig, mergeJsonConfig } from "../dist/lib.js";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const command = ["docker-gateway", "--profile", "Reviewed_1-2"];
const local = { adminEmail: "owner@example.test", adminPassword: "fixture-secret" };
const remote = { ...local, dokployUrl: "https://remote.example.test" };
const pipe = "npipe:////./pipe/dockerDesktopLinuxEngine";
const request = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "switchyard docker mcp "));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  // Use the bundled CLI with temporary stubs, never the installed engine
  // or a real MCP server. On Windows, .cmd shims would require a shell.
  for (const name of readdirSync(dist).filter((name) => name.endsWith(".js"))) {
    copyFileSync(join(dist, name), join(home, name));
  }
  writeFileSync(join(home, "package.json"), '{"type":"module"}');
  for (const entry of ["mcp-server", "mcp-gateway"]) {
    writeFileSync(join(home, entry + ".cjs"), `
      const { SWITCHYARD_MCP_DISABLE_DOCKER: disabled, DOCKER_SOCKET: socket, SWITCHYARD_MCP_READ_ONLY: viewer } = process.env;
      console.log(JSON.stringify({ entry: "${entry}", disabled, socket, viewer }));
    `);
  }
  const preload = join(home, "stub.cjs");
  writeFileSync(preload, `
    const cp = require("node:child_process");
    for (const method of ["spawn", "spawnSync"]) {
      const original = cp[method];
      cp[method] = (file, args, options) => {
        if (file !== "docker" || options.shell) throw Error("Unexpected launch");
        return original(process.execPath, [require.resolve("./docker.cjs"), ...args], options);
      };
    }
    require("node:module").syncBuiltinESMExports();
  `);
  writeFileSync(join(home, "docker.cjs"), `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    fs.appendFileSync("calls", JSON.stringify({ args, env: process.env }) + "\\n");
    console.error("fixture-secret");
    if (args[0] === "context") console.log(process.env.DOCKER_HOST || "${pipe}");
    else if (args[1] === "profile") {
      console.log("fixture-secret");
      if (args.at(-1) === "missing") process.exitCode = 1;
    } else if (args[1] === "gateway") {
      if (args.includes("broken")) process.exitCode = 23;
      else process.stdin.pipe(process.stdout);
    } else process.exitCode = 1;
  `);
  return (args = command, extraEnv = {}, config = local) => {
    const path = join(home, "owner.json");
    writeFileSync(path, JSON.stringify(config));
    const trace = join(home, "calls");
    writeFileSync(trace, "");
    const result = spawnSync(process.execPath, ["--require", preload, join(home, "cli.js"), "mcp", ...args], {
      cwd: home, encoding: "utf8", timeout: 20_000, windowsHide: true, input: request,
      env: {
        SYSTEMROOT: process.env.SYSTEMROOT, HOME: home, USERPROFILE: home, PATH: home,
        SWITCHYARD_CONFIG: path, DOKPLOY_PASSWORD: "fixture-secret", SWITCHYARD_KEY: "fixture-secret",
        MCP_GATEWAY_AUTH_TOKEN: "fixture-secret", SOME_OTHER_KEY: "fixture-secret", ...extraEnv,
      },
    });
    assert.ifError(result.error);
    const calls = readFileSync(trace, "utf8");
    assert.doesNotMatch(result.stdout + result.stderr + calls, /fixture-secret/);
    return { ...result, calls: calls.split("\n").filter(Boolean).map((line) => JSON.parse(line)) };
  };
}

test("owner launches one reviewed Docker profile over clean stdio with a pinned local socket", (t) => {
  const run = fixture(t);
  for (const host of [pipe, "unix:///var/run/docker.sock"]) {
    const result = run(command, { DOCKER_HOST: host });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, request);
    assert.equal(result.stderr, "");
    assert.deepEqual(result.calls.map(({ args }) => args), [
      ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
      ["mcp", "profile", "show", "Reviewed_1-2"],
      ["mcp", "gateway", "run", "--profile", "Reviewed_1-2", "--transport", "stdio", "--watch=false", "--log-calls=false"],
    ]);
    for (const { env } of result.calls) {
      assert.equal(env.DOCKER_HOST, host);
      assert.doesNotMatch(Object.keys(env).join(" "), /SWITCHYARD|DOKPLOY|MCP_GATEWAY/i);
    }
  }
});

test("missing profile, remote Docker and gateway errors fail closed without printing tool or profile diagnostics", (t) => {
  const run = fixture(t);
  for (const [result, count] of [
    [run(command, { DOCKER_HOST: "ssh://remote.example.test" }), 1],
    [run(command, { DOCKER_HOST: "npipe:////remote/pipe/docker_engine" }), 1],
    [run(command, { DOCKER_HOST: "unix:////remote/docker.sock" }), 1],
    [run(["docker-gateway", "--profile", "missing"]), 2],
    [run(["docker-gateway", "--profile", "broken"]), 3],
  ]) {
    assert.equal(result.status, 1);
    assert.equal(result.calls.length, count);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Docker MCP/);
  }
});

test("delegates, remote owners, invalid requests and other Switchyard modes cannot start Toolkit", (t) => {
  const run = fixture(t);
  for (const input of [
    [["docker-gateway"]], [["docker-gateway", "--profile", "--enable-all-servers"]],
    [["docker-gateway", "--profile", "private/name"]], [["docker-gateway", "--profile", "a".repeat(129)]],
    [[...command, "--profile", "other"]], [[...command, "--read-only"]], [[...command, "--project", "proj"]],
    [["connect", "--profile", "one"]], [["gateway", "--profile", "one"]], [["serve", "--profile", "one"]],
    [command, {}, {}], [command, {}, remote], [command, { SWITCHYARD_MCP_TOKEN: "fixture-secret" }],
    [command, { SWITCHYARD_MCP_READ_ONLY: "1" }], [command, { SWITCHYARD_MCP_DISABLE_DOCKER: "1" }],
  ]) {
    const result = run(...input);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
    assert.deepEqual(result.calls, []);
  }
});

test("local viewers and grant gateways use native telemetry and respect remote and explicit opt-outs", (t) => {
  const run = fixture(t);
  for (const args of [["serve", "--read-only"], ["gateway"]]) {
    for (const [env, config, disabled] of [[{}, local], [{ SWITCHYARD_MCP_DISABLE_DOCKER: "1" }, local, "1"], [{}, remote, "1"]]) {
      const result = run(args, env, config);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(result.calls, []);
      const state = JSON.parse(result.stdout);
      assert.equal(state.entry, args[0] === "gateway" ? "mcp-gateway" : "mcp-server");
      assert.equal(state.disabled, disabled);
      assert.equal(state.viewer, args[0] === "serve" ? "1" : undefined);
      if (process.platform === "win32") assert.equal(state.socket, "//./pipe/docker_engine");
    }
  }
});

test("owner setup never overwrites a Docker profile entry with unrestricted Switchyard access", () => {
  const args = ["mcp", ...command];
  const server = { command: "switchyard", args };
  assert.throws(() => mergeJsonConfig(JSON.stringify({ mcpServers: { switchyard: server } })), /limits access/);
  assert.throws(() => mergeCodexConfig(`[mcp_servers.switchyard]\ncommand = "switchyard"\nargs = ${JSON.stringify(args)}`), /limits access/);
});
