import assert from "node:assert/strict";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { planner, secret } from "../test-support/planner-cli.mjs";

for (const [provider, roles] of [
  ["railway", ["web", "worker"]],
  ["render", ["web", "worker", "cron", "database"]],
  ["vercel", ["cron"]],
  ["heroku", ["web", "worker"]],
  ["compose", ["web", "worker", "database"]],
]) {
  test(`migrate import maps the offline ${provider} sample without writing files`, (t) => {
    const { cwd, json } = planner(t, "migrate");
    const plan = json(["import", "--sample", provider, "--dry-run"]);
    assert.equal(plan.version, 1);
    assert.equal(plan.provider, provider);
    for (const role of roles) assert.ok(plan.services.some((service) => service.role === role));
    for (const item of plan.environment) {
      assert.deepEqual(Object.keys(item).sort(), ["name", "reference", "required", "secret", "service"]);
    }
    assert.deepEqual(readdirSync(cwd), []);
  });
}

test("migrate plan auto-detects Railway TOML and retains references without leaking literal values", (t) => {
  const { cwd, run, json } = planner(t, "migrate");
  const source = [
    "[deploy]",
    "numReplicas = 3",
    `startCommand = "npm start && echo ${secret}"`,
    "[variables]",
    `DB_PASSWORD = "${secret}"`,
    'DATABASE_URL = "${{db.DATABASE_URL}}"',
    `ANOTHER_LABEL = "postgres://account:${secret}@example.invalid/db"`,
  ].join("\n");
  writeFileSync(join(cwd, "railway.toml"), source);
  const plan = json(["plan", "--file", "railway.toml"]);
  assert.equal(plan.provider, "railway");
  assert.equal(plan.services[0].replicas, 3);
  assert.equal(plan.services[0].startCommand, null);
  assert.ok(plan.environment.some((item) => item.name === "DATABASE_URL" && item.reference === "db.DATABASE_URL"));
  assert.ok(plan.environment.some((item) => item.name === "DB_PASSWORD" && item.secret && item.required));
  const { stdout } = run(["import", "railway.toml", "--dry-run"]);
  assert.match(stdout, /DB_PASSWORD/);
  assert.match(stdout, /db\.DATABASE_URL/);
  assert.deepEqual(readdirSync(cwd), ["railway.toml"]);
});

test("migrate import discards YAML literals, fallback defaults, and host paths in text and JSON", (t) => {
  const { cwd, run, json } = planner(t, "migrate");
  writeFileSync(join(cwd, "docker-compose.yml"), [
    "services:",
    "  web:",
    "    image: node:22",
    "    environment:",
    "      API_TOKEN: " + secret,
    "      LOG_LEVEL: ${LEVEL:-" + secret + "}",
    "    volumes:",
    "      - /srv/" + secret + ":/data",
  ].join("\n"));
  const plan = json(["import", "docker-compose.yml"]);
  assert.ok(plan.environment.some((item) => item.name === "LOG_LEVEL" && !item.required && item.reference === "LEVEL"));
  assert.ok(plan.volumes.some((volume) => volume.kind === "bind" && volume.mountPath === "/data" && volume.name === null));
  assert.match(run(["import", "docker-compose.yml"]).stdout, /API_TOKEN/);
});

test("migrate import fails closed on invalid bytes, oversized files and parser errors", (t) => {
  const { cwd, json, run } = planner(t, "migrate");
  const filename = join(cwd, "Procfile");
  const max = "web: npm start\n#".padEnd(65536, "x");
  writeFileSync(filename, max);
  assert.equal(json(["import", "Procfile"]).provider, "heroku");
  writeFileSync(filename, max + "x");
  json(["import", "Procfile"], 1);
  writeFileSync(filename, Buffer.concat([Buffer.from("web: npm start\n#"), Buffer.from([0xff])]));
  json(["import", "Procfile"], 1);
  for (const [file, source] of [
    ["railway.json", `{"deploy": ${secret}}`],
    ["render.yaml", `services: [${secret}`],
    ["railway.toml", `[deploy]\nstartCommand = "${secret}`],
    ["vercel.json", `{"env":{"KEY":"${secret}"},"__proto__":{}}`],
  ]) {
    writeFileSync(join(cwd, file), source);
    json(["import", file], 1);
    assert.equal(run(["import", file], 1).stdout, "");
  }
});

test("migrate refuses conflicting arguments, URLs and unknown options without printing them", (t) => {
  const { json, run } = planner(t, "migrate");
  for (const args of [
    ["import", "--file", "https://example.invalid/" + secret],
    ["import", "Procfile", "--sample", "heroku"],
    ["import", "--sample", "render", "--provider", "compose"],
    ["import", "--sample", secret],
    ["import", "--" + secret],
    ["validate", "--profile", "../" + secret],
    ["playbook", "--sample", "app", "--profile", "profile.json"],
    ["playbook", "app", "--method", secret],
  ]) json(args, 1);
  assert.equal(run(["import", "--token=" + secret], 1).stdout, "");
});

test("migrate playbook generates and revalidates an offline Supabase runbook", (t) => {
  const { cwd, json, run } = planner(t, "migrate");
  const target = "postgres-to-supabase";
  const book = json(["playbook", target, "--dry-run"]);
  assert.deepEqual(book.profile, json(["profile", target]));
  assert.equal(book.dryRun, true);
  assert.equal(book.ready, true);
  assert.equal(book.method, "logical");
  assert.ok(book.preflight.length && book.phases.length && book.verification.length);
  assert.ok(book.abortCriteria.length && book.rollback.length);
  const path = join(cwd, "book.json");
  writeFileSync(path, JSON.stringify(book, null, 2));
  assert.deepEqual(json(["validate", "--playbook", "book.json", "--dry-run"]), book);
  assert.match(run(["playbook", "--sample", target]).stdout, /Rollback/);

  // A duplicate, escaped key can conceal an unsafe phase list from JSON.parse.
  const duplicate = JSON.stringify(book).replace('"phases":',
    '"\\u0070hases":[{"commands":["echo ' + secret + '"]}],"phases":');
  assert.deepEqual(JSON.parse(duplicate), book);
  writeFileSync(path, duplicate);
  json(["validate", "--playbook", "book.json"], 1);
  book.phases[0].commands.push("echo " + secret);
  writeFileSync(path, JSON.stringify(book));
  json(["validate", "--playbook", "book.json"], 1);
  assert.equal(run(["validate", "--playbook", "book.json"], 1).stdout, "");
});

test("migrate validates explicit profiles, returns 2 for blockers and rejects injected inputs", (t) => {
  const { cwd, json } = planner(t, "migrate");
  const profile = json(["profile", "postgres-to-postgres", "--method", "dump"]);
  assert.equal(profile.method, "dump");
  const file = "profile.json";
  const save = (fields) => writeFileSync(join(cwd, file), JSON.stringify({ ...profile, ...fields }));
  save({ maxFreezeMinutes: 120 });
  const generated = json(["playbook", "--profile", file]);
  assert.equal(generated.method, "dump");
  assert.ok(generated.ready);
  assert.deepEqual(json(["validate", "--profile", file]), generated);
  json(["validate", "postgres-to-supabase", "--profile", file], 1);
  save({ maxFreezeMinutes: 1 });
  const blocked = json(["validate", "--profile", file], 2);
  assert.equal(blocked.ready, false);
  assert.ok(blocked.preflight.some((item) => item.status === "blocker"));
  save({ extensions: ["vector", "x'; SELECT '" + secret] });
  json(["playbook", "--profile", file], 1);
  save({ url: "postgres://account:" + secret + "@example.invalid/db" });
  json(["validate", "--profile", file], 1);
});

test("migrate supports sample method selection and app-only blue-green cutover", (t) => {
  const { json } = planner(t, "migrate");
  const dump = json(["playbook", "--sample", "postgres-to-supabase", "--method", "dump"], 2);
  assert.equal(dump.method, "dump");
  assert.ok(dump.estimate.freezeMinutes > dump.profile.maxFreezeMinutes);
  const app = json(["validate", "app", "--dry-run"]);
  assert.equal(app.method, "blue-green");
  assert.doesNotMatch(JSON.stringify(app.phases), /pg_dump|pg_restore/);
});
