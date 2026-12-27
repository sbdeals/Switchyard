import assert from "node:assert/strict";
import test from "node:test";

import { getStaticTOMLValue, parseTOML } from "toml-eslint-parser";
import { mergeCodexConfig, mergeJsonConfig, UserError } from "../dist/lib.js";

const entry = { command: "switchyard", args: ["mcp", "serve"] };
const read = (text) => getStaticTOMLValue(parseTOML(text.replace(/^\uFEFF/, ""))).mcp_servers.switchyard;

test("Codex setup creates one credential-free stdio entry and leaves unrelated bytes intact", () => {
  const toml = '[mcp_servers.switchyard]\ncommand = "switchyard"\nargs = ["mcp", "serve"]\n';
  assert.equal(mergeCodexConfig(""), toml);
  assert.equal(mergeCodexConfig(toml), toml);
  const custom = "[mcp_servers.switchyard] # custom\ncommand='switchyard'\nargs = [\n  'mcp', # subcommand\n  'serve',\n]";
  assert.equal(mergeCodexConfig(custom), custom);
  const before = `# personal settings
model = "a-model"
instructions = """
[mcp_servers.switchyard]
command = "inside a multiline string"
"""
[projects."/home/user/Switchyard"]
trust_level = "trusted"
[mcp_servers.switchyard_dev]
command = "other" # untouched
[[plugins]]
name = "test"`;
  const updated = mergeCodexConfig(before);
  assert.equal(updated, before + "\n\n" + toml);
  assert.deepEqual(read(updated), entry);
  assert.equal(mergeCodexConfig(updated), updated);
});

test("replaces only the old launch fields, retaining comments, env, tool approvals, BOM and CRLF", () => {
  const before = [
    "\uFEFF# keep me", 'model = "a-model"', "", "[mcp_servers.switchyard] # header",
    'command = "npx" # command', "args = [", '  "-y", # flag', '  "switchyard-cli", # package', '  "mcp", "serve"', "] # args",
    "enabled = false", "tool_timeout_sec = 123", 'env_vars = ["MY_TOKEN"]',
    "[mcp_servers.switchyard.env]", 'USER_FLAG = "not a managed value"', "",
    "[mcp_servers.switchyard.tools.service_action]", 'approval_mode = "prompt"',
    "[mcp_servers.other]", 'command = "other"',
  ].join("\r\n");
  const updated = mergeCodexConfig(before);
  assert.deepEqual(read(updated), { ...read(before), ...entry });
  assert.ok(updated.startsWith(before.slice(0, before.indexOf("command"))));
  assert.ok(updated.endsWith(before.slice(before.indexOf("enabled"))));
  assert.doesNotMatch(updated, /(?<!\r)\n/);
  for (const comment of before.match(/#[^\r\n]+/g)) assert.ok(updated.includes(comment));
  for (const table of ["[mcp_servers.switchyard]", "[mcp_servers.switchyard.env]"]) {
    assert.equal(updated.split(table).length, 2);
  }
  assert.equal(mergeCodexConfig(updated), updated);
});

for (const before of [
  "[mcp_servers.switchyard] # empty",
  '[ mcp_servers . "switchyard" ]\nargs = []\n[features]\nfoo = true',
  "[mcp_servers.switchyard.env]\nKEY='kept'",
  "[mcp_servers.switchyard]\ncommand = 'npx'\nargs = ['switchyard-cli','mcp','serve']\n[mcp_servers.switchyard.env]\nKEY='kept'",
  "mcp_servers.switchyard.command = 'npx'\nmcp_servers.switchyard.args = ['switchyard-cli','mcp','serve']",
  "[mcp_servers]\n'switchyard'.args = []",
  "[mcp_servers]\nswitchyard = { command = 'npx', args = ['switchyard-cli','mcp','serve'], enabled = false }",
  'mcp_servers = { switchyard = { env = { KEY = "kept" } } }',
]) {
  test(`Codex updates an existing table without duplication: ${before.replaceAll("\n", " ")}`, () => {
    const next = mergeCodexConfig(before);
    assert.deepEqual(read(next), { ...read(before), ...entry });
    assert.equal(mergeCodexConfig(next), next);
  });
}

test("refuses to overwrite malformed, duplicate or HTTP MCP definitions", () => {
  for (const input of [
    'password = "sensitive', "[mcp_servers.switchyard]\n[mcp_servers.switchyard]",
    "mcp_servers = 42", "[[mcp_servers.switchyard]]", '[mcp_servers.switchyard]\nurl = "https://host/sensitive"',
    'mcp_servers.switchyard.type = "http"', '[mcp_servers.switchyard.args]\nmode = "sensitive"',
  ]) {
    assert.throws(() => mergeCodexConfig(input), (e) => e instanceof UserError && !e.message.includes("sensitive"));
  }
  for (const input of ["{", "[]", '{"mcpServers":{"switchyard":{"url":"sensitive"}}}', '{"mcpServers":null}']) {
    assert.throws(() => mergeJsonConfig(input), UserError);
  }
});

test("JSON setup preserves client settings, other servers and custom environment", () => {
  const servers = { other: { command: "other" }, switchyard: { args: [], env: { CUSTOM: "preserved" } } };
  const result = mergeJsonConfig(JSON.stringify({ mcpServers: servers, enabled: false }));
  assert.deepEqual(JSON.parse(result), {
    mcpServers: { ...servers, switchyard: { ...servers.switchyard, ...entry } }, enabled: false,
  });
  assert.equal(mergeJsonConfig(result), result);
  assert.match(mergeJsonConfig('{\n  // keep comment\n  "mcpServers": {}\n}'), /keep comment/);
});

test("JSON setup refuses duplicate launch fields or incompatible transport without quoting old values", () => {
  for (const source of [
    '{"mcpServers":{}, "mcpServers":{"switchyard":{"command":"private"}}}',
    '{"mcpServers":{"switchyard":{}, "switchyard":{"command":"private"}}}',
    '{"mcpServers":{"switchyard":{"command":"private", "command":"other"}}}',
    '{"mcpServers":{"switchyard":{"type":"http", "headers":{"token":"private"}}}}',
  ]) assert.throws(() => mergeJsonConfig(source), (error) => error instanceof UserError && !error.message.includes("private"));
});

test("owner setup preserves read-only and delegated connections in both client formats", () => {
  for (const args of [
    ["mcp", "team", "--url", "https://private"], ["mcp", "admin", "--url=https://private"],
    ["mcp", "--url", "https://private", "team"], ["mcp", "admin"],
    ["mcp", "serve", "--read-only"], ["mcp", "connect", "--url", "private"],
    ["switchyard-cli", "mcp", "connect"], ["C:\\Tools\\mcp-connect.cjs"], ["mcp/dist/connect.js"],
    ["-c", "switchyard mcp serve '--read-only'"], ["-c", "switchyard mcp 'connect'"],
    ["-c", 'node "/opt/switchyard/mcp/dist/connect.js"'],
  ]) {
    const limited = { command: "switchyard", args };
    const refuse = (error) => error instanceof UserError && /limits access/.test(error.message) && !error.message.includes("private");
    assert.throws(() => mergeCodexConfig(`mcp_servers.switchyard = { args = ${JSON.stringify(args)} }`), refuse);
    assert.throws(() => mergeCodexConfig(`[mcp_servers."switchyard"]\ncommand = "switchyard"\nargs = ${JSON.stringify(args)}`), refuse);
    assert.throws(() => mergeJsonConfig(JSON.stringify({ mcpServers: { switchyard: limited } })), refuse);
  }
});

test("owner setup leaves separately named restricted profiles intact", () => {
  const other = 'mcp_servers.switchyard_team.command = "switchyard"\nmcp_servers.switchyard_team.args = ["mcp","team"]\n';
  const toml = mergeCodexConfig(other);
  assert.ok(toml.startsWith(other));
  assert.deepEqual(read(toml), entry);
  const aliases = { switchyard_admin: { command: "switchyard", args: ["mcp", "admin"] }, "switchyard-team": { args: ["mcp", "connect"] } };
  const json = mergeJsonConfig(JSON.stringify({ mcpServers: aliases }));
  assert.deepEqual(JSON.parse(json).mcpServers, { ...aliases, switchyard: entry });
});

test("owner setup refuses scoped settings even in a partial profile without exposing secrets", () => {
  const refuse = (error) => error instanceof UserError && /No file changed/.test(error.message) && !error.message.includes("private");
  for (const toml of [
    '[mcp_servers.switchyard.env]\nSWITCHYARD_TEAM_TOKEN = "private"',
    'mcp_servers.switchyard.env.SWITCHYARD_SESSION_COOKIE = "private"',
    'mcp_servers.switchyard = { env = { SWITCHYARD_MCP_TOKEN = "private" } }',
    'mcp_servers.switchyard.env_vars = ["CUSTOM", "SWITCHYARD_MCP_READ_ONLY"]',
    'mcp_servers.switchyard.bearer_token_env_var = "private"',
  ]) assert.throws(() => mergeCodexConfig(toml), refuse);
  for (const profile of [
    { env: { SWITCHYARD_MCP_TOKEN: "private" } }, { env_vars: ["SWITCHYARD_TEAM_TOKEN"] },
    { command: "npx", args: ["switchyard-cli", "mcp", "serve"], env: { SWITCHYARD_MCP_READ_ONLY: "1" } },
    { bearer_token_env_var: "private" },
  ]) assert.throws(() => mergeJsonConfig(JSON.stringify({ mcpServers: { switchyard: profile } })), refuse);
});

test("owner setup refuses shell wrappers and ambiguous launch fields without disclosing arguments", () => {
  for (const [command, args] of [
    ["sh", ["-c", "switchyard mcp serve '--read-only'"]],
    ["/bin/bash", ["-lc", "switchyard mcp 'connect'"]],
    ["C:\\Windows\\System32\\cmd.exe", ["/c", "private.cmd"]],
    ["pwsh.exe", ["-File", "private.ps1"]],
    ["env", ["sh", "-c", "switchyard mcp $MODE"]],
    ["npx", ["-y", "switchyard-cli", "mcp", "team", "--url", "https://private"]],
    ["node", ["private/cli.js", "mcp", "admin"]],
    ["node", ["private/mcp-cluster.cjs"]], ["./private-wrapper", ["mcp", "serve"]],
    ["switchyard", ["mcp", "serve", "--profile=private"]], ["switchyard", ["mcp team"]],
    ["switchyard", ["--read-only", "mcp", "serve"]],
    ["npx", ["private", "mcp", "serve"]], ["npx", ["--private", "switchyard-cli", "mcp", "serve"]],
    ["private", []], ["switchyard", []], ["node", ["private.js", "--test"]],
    ["node", "private"], ["node", [["private"]]], [42, ["private"]],
  ]) {
    const toml = '[mcp_servers.switchyard]\ncommand = ' + JSON.stringify(command) + '\nargs = ' + JSON.stringify(args);
    const json = JSON.stringify({ mcpServers: { switchyard: { command, args } } });
    const refuse = (error) => error instanceof UserError && /No file changed/.test(error.message) && !error.message.includes("private");
    assert.throws(() => mergeCodexConfig(toml), refuse);
    assert.throws(() => mergeJsonConfig(json), refuse);
  }
});

test("owner setup refuses an unfamiliar command even when arguments are absent", () => {
  const refuse = (error) => error instanceof UserError && !error.message.includes("private");
  assert.throws(() => mergeCodexConfig('mcp_servers.switchyard.command = "private"'), refuse);
  assert.throws(() => mergeJsonConfig('{"mcpServers":{"switchyard":{"command":"private"}}}'), refuse);
});

test("owner setup can still migrate a direct owner launch in either format", () => {
  const owner = { command: "npx", args: ["switchyard-cli", "mcp", "serve"] };
  const toml = 'mcp_servers.switchyard = { command = "npx", args = ' + JSON.stringify(owner.args) + ' }';
  const settings = { type: "stdio", env: { CUSTOM: "preserved" }, disabled: true };
  const json = JSON.stringify({ mcpServers: { switchyard: { ...owner, ...settings } } });
  assert.deepEqual(read(mergeCodexConfig(toml)), entry);
  assert.deepEqual(JSON.parse(mergeJsonConfig(json)).mcpServers.switchyard, { ...entry, ...settings });
  const current = '{"mcpServers":{"switchyard":{"command":"switchyard","args":["mcp", /* keep */ "serve"]}}}';
  assert.equal(mergeJsonConfig(current), current);
});
