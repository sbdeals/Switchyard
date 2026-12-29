import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
function run(...args) {
  return spawnSync(process.execPath, [cli, "mcp", ...args], {
    encoding: "utf8", timeout: 10_000,
    // Attempting to read owner config would fail to parse this file.
    env: { SWITCHYARD_CONFIG: cli, SWITCHYARD_MCP_TOKEN: "private-fixture", DOKPLOY_PASSWORD: "private-fixture" },
    input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) + "\n",
  });
}

test("mcp agent loads the bundled bridge and requires its own key", () => {
  const { stdout, stderr, status } = run("agent");
  assert.equal(status, 0, stderr);
  const response = JSON.parse(stdout);
  assert.equal(response.id, 1);
  assert.match(response.error.message, /SWITCHYARD_KEY/);
  assert.doesNotMatch(stdout + stderr, /private-fixture/);
});

test("mcp agent rejects options for other connection types", () => {
  for (const options of [["--client", "codex"], ["--url", "http://localhost:3741/mcp"], ["--read-only"]]) {
    const { stdout, stderr, status } = run("agent", ...options);
    assert.equal(status, 1);
    assert.equal(stdout, "");
    assert.match(stderr, /switchyard mcp --help/);
  }
});

test("mcp help identifies the dashboard command and both environment variables", () => {
  const { stdout, status } = run("--help");
  assert.equal(status, 0);
  assert.match(stdout, /switchyard mcp agent/);
  assert.match(stdout, /SWITCHYARD_URL/);
  assert.match(stdout, /SWITCHYARD_KEY/);
});
