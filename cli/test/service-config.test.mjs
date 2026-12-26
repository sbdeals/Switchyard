import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { configCommand, serviceConfig, UserError } from "../dist/lib.js";

const application = {
  applicationId: "app/1", name: "api", sourceType: "github",
  buildType: "dockerfile", dockerfile: "src/Dockerfile", watchPaths: ["src/**", "!src/tests/**"],
  command: "node server.js", replicas: 2, restartPolicySwarm: { Condition: "on-failure", MaxAttempts: 3 },
  healthCheckSwarm: { Test: ["CMD-SHELL", "curl -f http://localhost:8080/ready"], Timeout: 5e9 },
  password: "synthetic-registry", env: "API_KEY=synthetic-secret", buildArgs: "SECRET=synthetic-build",
  refreshToken: "synthetic-webhook",
};
const expected = {
  build: { builder: "DOCKERFILE", dockerfilePath: application.dockerfile, watchPatterns: application.watchPaths },
  deploy: {
    startCommand: application.command, numReplicas: 2, healthcheckPath: "/ready", healthcheckTimeout: 5,
    restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 3, cronSchedule: "0 8 * * 1-5",
  },
};
const schedule = {
  name: "Switchyard service cron", timezone: "UTC", enabled: true, command: "synthetic-command",
  cronExpression: expected.deploy.cronSchedule,
};

async function fixture(t, app = application, schedules = [schedule]) {
  const directory = await mkdtemp(join(tmpdir(), "cli-service-config-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const link = { projectId: "p1", environmentId: "e1", applicationId: application.applicationId };
  await mkdir(join(directory, ".switchyard"));
  await writeFile(join(directory, ".switchyard/link.json"), JSON.stringify(link));
  const requests = [];
  const lines = [];
  const client = { async request(path, init) {
    requests.push(path);
    assert.equal(init, undefined);
    if (path === "project.all") return [{ projectId: "p1", environments: [{ environmentId: "e1", applications: [application] }] }];
    if (path === "application.one?applicationId=app%2F1") return app;
    if (path === "schedule.list?id=app%2F1&scheduleType=application") return schedules;
    assert.fail("unexpected request");
  } };
  return { directory, client, requests, lines, log: line => lines.push(line) };
}

test("config export reads the linked app and includes only portable deployment settings", async t => {
  const options = await fixture(t);
  await serviceConfig("export", undefined, { format: "json" }, options);
  assert.deepEqual(JSON.parse(options.lines[0]), expected);
  assert.deepEqual(options.requests, [
    "project.all", "application.one?applicationId=app%2F1", "schedule.list?id=app%2F1&scheduleType=application",
  ]);
  await serviceConfig("export", undefined, { service: "api", format: "railway.toml" }, options);
  const toml = options.lines.pop();
  assert.match(toml, /\[build\][\s\S]*\[deploy\][\s\S]*cronSchedule = "0 8 \* \* 1-5"/);
  assert.doesNotMatch(toml, /synthetic/);
  await writeFile(join(options.directory, "railway.toml"), toml);
  await serviceConfig("diff", undefined, {}, options);
  assert.match(options.lines.at(-1), /No changes/);
});

test("config diff compares explicit fields only and suppresses unknown keys and terminal controls", async t => {
  const options = await fixture(t);
  const data = { deploy: { numReplicas: 4, startCommand: "echo \x1b[31m", "synthetic-secret": "bad" } };
  await writeFile(join(options.directory, "desired.json"), JSON.stringify(data));
  await serviceConfig("diff", "desired.json", { service: "api" }, options);
  assert.deepEqual(options.lines, [
    "Ignored 1 unsupported config key(s).", "deploy.startCommand  [change hidden]", "deploy.numReplicas  2 -> 4",
  ]);
});

test("config diff fails locally before auth on malformed input, invalid config or oversized data", async t => {
  const options = await fixture(t);
  await writeFile(join(options.directory, "railway.toml"), "[deploy]\nnumReplicas = 3");
  for (const input of [
    "not-json synthetic-secret", Buffer.from([0xff, 0xfe]), " ".repeat(65537), '{"deploy":{"cronSchedule":"70 * * * *"}}',
  ]) {
    await writeFile(join(options.directory, "switchyard.json"), input);
    await assert.rejects(serviceConfig("diff", undefined, {}, options), error =>
      error instanceof UserError && !error.message.includes("synthetic"));
  }
  assert.deepEqual(options.requests, []);
  assert.deepEqual(options.lines, []);
});

test("config export refuses credentials in command text without silently damaging deployable files", async t => {
  const app = { ...application, command: "node app.js synthetic-secret" };
  const options = await fixture(t, app);
  await assert.rejects(serviceConfig("export", undefined, {}, options), /--show-secrets/);
  assert.deepEqual(options.lines, []);
  await serviceConfig("export", undefined, { format: "switchyard.json", showSecrets: true }, options);
  assert.equal(JSON.parse(options.lines[0]).deploy.startCommand, app.command);
  assert.doesNotMatch(options.lines[0], /synthetic-registry|API_KEY|synthetic-command/);
});

test("config export verifies the application and refuses ambiguous or non-UTC service schedules", async t => {
  for (const [app, schedules] of [
    [{ ...application, applicationId: "different" }, []], [application, [schedule, schedule]],
    [application, [{ ...schedule, timezone: "America/New_York" }]],
  ]) {
    const options = await fixture(t, app, schedules);
    await assert.rejects(serviceConfig("export", undefined, {}, options), UserError);
    assert.deepEqual(options.lines, []);
  }
});

test("service actions reject conflicting host setting flags before connecting", async () => {
  for (const args of [
    ["set", "adminPassword", "synthetic-secret", { service: "api" }],
    ["export", "synthetic-secret", undefined, {}],
    ["export", undefined, undefined, { format: "synthetic-secret" }],
    ["diff", "railway.toml", undefined, { format: "json" }],
  ]) {
    await assert.rejects(configCommand(...args), error =>
      error instanceof UserError && !error.message.includes("synthetic"));
  }
});
