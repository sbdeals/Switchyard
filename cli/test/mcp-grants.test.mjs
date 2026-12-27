import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const hash = (input) => createHash("sha256").update(input).digest("hex");
const create = ["grant", "--name", "Review agent", "--project", "project_1"];

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "switchyard-grants-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const config = join(home, "owner.json");
  const file = config + ".mcp-grants.json";
  const owner = { adminEmail: "owner@example.test", adminPassword: "fixture-secret", dokployUrl: "https://demo.example.test" };
  writeFileSync(config, JSON.stringify(owner));
  const options = {
    cwd: home, encoding: "utf8", timeout: 30_000,
    env: {
      ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: home,
      SWITCHYARD_CONFIG: "owner.json", SWITCHYARD_MCP_GRANTS_FILE: join(home, "wrong.json"),
      DOKPLOY_URL: "https://untrusted.example.test", DOKPLOY_EMAIL: "other@example.test",
    },
  };
  function run(...args) {
    const result = spawnSync(process.execPath, [cli, "mcp", ...args], options);
    assert.ifError(result.error);
    assert.doesNotMatch(result.stderr + result.stdout, /fixture-secret/);
    assert.doesNotMatch(result.stderr, /sy_mcp_|tokenHash|\n +at /);
    return result;
  }
  function json(...args) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const concurrent = (...args) => promisify(execFile)(process.execPath, [cli, "mcp", ...args], options);
  return { home, config, owner, file, run, json, concurrent };
}

test("grant defaults to one day of viewer access and never persists or relists the token", (t) => {
  const { home, file, owner, json, run } = fixture(t);
  assert.deepEqual(json("grants"), []);
  const before = Date.now();
  const { token, ...grant } = json(...create);
  assert.match(token, /^sy_mcp_[A-Za-z0-9_-]{43}$/);
  assert.match(grant.id, /^[0-9a-f]{32}$/);
  const issued = Date.parse(grant.expiresAt) - 86_400_000;
  assert.ok(issued >= before && issued <= Date.now());
  assert.deepEqual(grant, {
    id: grant.id, name: "Review agent", projectId: "project_1", role: "viewer", runtime: true, expiresAt: grant.expiresAt,
  });
  assert.deepEqual(readdirSync(home).sort(), ["owner.json", "owner.json.mcp-grants.json"]);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  const stored = readFileSync(file, "utf8");
  assert.doesNotMatch(stored, /sy_mcp_|owner@|fixture-secret/);
  assert.deepEqual(JSON.parse(stored), { version: 1, grants: [{
    ...grant, expiresAt: Date.parse(grant.expiresAt),
    audience: hash(JSON.stringify([owner.dokployUrl, owner.adminEmail])), tokenHash: hash(token),
  }] });
  assert.deepEqual(json("grants"), [{ ...grant, expired: false }]);
  const revoke = run("revoke", "--id", grant.id);
  assert.equal(revoke.status, 0);
  assert.doesNotMatch(revoke.stdout, /sy_mcp_|tokenHash/);
  assert.deepEqual(json("grants"), []);
  assert.equal(run("revoke", "--id", grant.id).status, 1);
});

test("issuing or revoking a grant does not upgrade an older grant's Docker permissions", (t) => {
  const { file, json, run } = fixture(t);
  const legacy = json(...create, "--role", "operator");
  const store = JSON.parse(readFileSync(file, "utf8"));
  delete store.grants[0].runtime;
  writeFileSync(file, JSON.stringify(store));
  const current = json(...create, "--role", "operator");
  const listed = json("grants");
  assert.equal(listed.find(g => g.id === current.id).runtime, true);
  assert.equal(listed.find(g => g.id === legacy.id).runtime, false);
  assert.equal(run("revoke", "--id", current.id).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), store);
});

test("operators keep the exact environment and can be revoked after owner config changes", (t) => {
  const { config, file, run, json } = fixture(t);
  const before = Date.now();
  const { id, role, environmentId, expiresAt } = json(...create, "--role", "operator", "--environment", "dev-1", "--ttl-hours", "720");
  assert.equal(role, "operator");
  assert.equal(environmentId, "dev-1");
  assert.ok(Date.parse(expiresAt) >= before + 720 * 3_600_000);
  const store = JSON.parse(readFileSync(file, "utf8"));
  store.grants[0].expiresAt = 1;
  writeFileSync(file, JSON.stringify(store));
  writeFileSync(config, "{}");
  assert.equal(json("grants")[0].expired, true);
  for (const args of [create, ["gateway"], ["serve", "--read-only"]]) {
    assert.match(run(...args).stderr, /Set adminEmail and adminPassword/);
  }
  assert.equal(run("revoke", "--id", id).status, 0);
  assert.deepEqual(json("grants"), []);
});

test("invalid roles, lifetime, scope and mixed modes never issue access or start an owner server", (t) => {
  const { file, run } = fixture(t);
  for (const args of [
    ["grant", "--project", "p"], ["grant", "--name", "x"], ["grant", "--name", "x", "--project", "*"],
    ["grant", "--name", "x\ny", "--project", "p"], [...create, "--environment", "p/dev"],
    [...create, "--role", "admin"], ...["0", "721", "1.5", "1e2"].map((ttl) => [...create, "--ttl-hours", ttl]),
    [...create, "--dry-run"], ["gateway", "--port", "65536"], ["connect", "--client", "claude"],
    ["serve", "--project", "p"], ["--client", "claude", "--read-only"],
    ...[create, ["grants"], ["revoke", "--id", "0".repeat(32)], ["gateway"], ["connect"]]
      .map((command) => [...command, "--read-only"]),
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1, JSON.stringify(args));
    assert.equal(result.stdout, "");
  }
  assert.equal(existsSync(file), false);
});

test("unreadable or malformed stores are preserved and never copied into diagnostics", (t) => {
  const { file, run, json } = fixture(t);
  const { id } = json(...create);
  if (process.platform !== "win32") {
    chmodSync(file, 0o644);
    assert.equal(run(...create).status, 1);
    chmodSync(file, 0o600);
  }
  writeFileSync(file, '{"version":1,"grants":[{"name":"fixture-secret"}]}');
  const before = readFileSync(file, "utf8");
  for (const args of [create, ["grants"], ["revoke", "--id", id]]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(readFileSync(file, "utf8"), before);
  }
});

test("concurrent CLI processes retain every grant and cannot resurrect revoked access", async (t) => {
  const { json, concurrent } = fixture(t);
  const { id } = json(...create);
  const writes = await Promise.all([
    concurrent("revoke", "--id", id),
    ...Array.from({ length: 6 }, (_, i) => concurrent(...create, "--environment", "env-" + i)),
  ]);
  const created = writes.slice(1).map(({ stdout }) => JSON.parse(stdout));
  assert.equal(new Set(created.map((g) => g.token)).size, 6);
  assert.deepEqual(json("grants").map((g) => g.id).sort(), created.map((g) => g.id).sort());
});
