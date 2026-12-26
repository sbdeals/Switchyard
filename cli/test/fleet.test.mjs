import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { planner, secret } from "../test-support/planner-cli.mjs";

test("fleet init creates a private, editable inventory and never overwrites it", (t) => {
  const { cwd, json, run } = planner(t, "fleet");
  const path = join(cwd, "fleet.json");
  const plan = json(["init", "--sample", "hybrid"]);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), plan);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o077, 0);
  json(["init", "--sample", "homelab"], 1);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), plan);
  const inventory = json(["inventory"]);
  assert.deepEqual(inventory.nodes.map(({ health, ...node }) => node), plan.nodes);
  assert.ok(inventory.nodes.every(({ health }) => ["online", "stale", "offline", "unknown"].includes(health)));
  assert.match(run(["inventory", "--file", "fleet.json"]).stdout, /mac-mini/);
  assert.deepEqual(readdirSync(cwd), ["fleet.json"]);
});

test("fleet generate emits the validated policy, isolated ingress and setup instructions", (t) => {
  const { json, run } = planner(t, "fleet");
  const report = json(["validate", "--sample", "hybrid", "--dry-run"]);
  assert.ok(!report.findings.some(({ severity }) => severity === "critical"));
  const acl = json(["generate", "acl", "--sample", "hybrid"]);
  assert.deepEqual(acl, JSON.parse(report.configs.acl));
  assert.ok(acl.grants.length && acl.ssh.length && Object.keys(acl.tagOwners).length);
  const ingress = run(["generate", "ingress", "--sample", "hybrid"]).stdout;
  assert.equal(ingress.trim(), report.configs.ingress.trim());
  assert.match(ingress, /app\.example\.com/);
  assert.match(ingress, /http_status:404/);
  assert.doesNotMatch(ingress, /11434|5432/);
  const { commands } = json(["generate", "commands", "--sample", "hybrid"]);
  assert.match(commands.join("\n"), /cloudflared/);
  assert.match(commands.join("\n"), /tailscale/);
});

test("fleet validation reports critical findings and blocks exports with status 2", (t) => {
  const { cwd, json, run } = planner(t, "fleet");
  const plan = json(["sample", "unsafe"]);
  writeFileSync(join(cwd, "unsafe.json"), JSON.stringify(plan));
  const report = json(["validate", "unsafe.json"], 2);
  assert.ok(report.findings.some(({ severity, message, fix }) => severity === "critical" && message && fix));
  assert.equal(report.configs, null);
  assert.deepEqual(json(["generate", "all", "unsafe.json"], 2), { configs: null, findings: report.findings });
  const { stdout, stderr } = run(["generate", "ingress", "--sample", "unsafe"], 2);
  assert.equal(stdout, "");
  assert.match(stderr, /critical/i);
});

test("fleet rejects malformed input and injected identifiers without echoing them", (t) => {
  const { cwd, json } = planner(t, "fleet");
  const plan = json(["sample", "homelab"]);
  const file = join(cwd, "fleet.json");
  plan.nodes[0].hostname = `edge; echo ${secret}`;
  writeFileSync(file, JSON.stringify(plan));
  json(["generate", "commands"], 1);
  writeFileSync(file, `{"password": ${secret}}`);
  json(["validate"], 1);
  json(["validate", "--sample", "hybrid", "--file", "fleet.json"], 1);
  json(["validate", `--token=${secret}`], 1);
  json(["sample", secret], 1);
});

test("fleet refuses parent traversal and symbolic links for both reads and writes", (t) => {
  const { cwd, json } = planner(t, "fleet");
  const dir = join(cwd, "plans");
  mkdirSync(dir);
  json(["init", "plans/demo.json"]);
  symlinkSync(dir, join(cwd, "alias"), "junction");
  for (const folder of ["plans/../plans", "alias"]) {
    json(["inventory", `${folder}/demo.json`], 1);
    json(["init", `${folder}/new.json`], 1);
  }
  assert.deepEqual(readdirSync(dir), ["demo.json"]);
});
