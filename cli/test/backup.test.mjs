import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";

import { createBackupCommand, UserError } from "../dist/lib.js";

const token = "sealed_session_from_dashboard_".repeat(3);
const origin = "https://dashboard.example.test:8443";
const env = { SWITCHYARD_SESSION_COOKIE: token, SWITCHYARD_DASHBOARD_URL: origin + "/" };
const secret = "do-not-echo";
const schedule = { kind: "postgres", target: "invoices", enabled: true, keep: 7, cron: "0 4 * * MON", status: "verified" };
const rotation = { name: "BACKUP_SIGNING", activeVersion: 3, stage: "verified" };
const time = "2026-05-01T01:00:00Z";
const part = {
  id: "base", type: "snapshot", parentId: null, start: time, end: time, bytes: 80,
  sha256: "a".repeat(64), observedSha256: "a".repeat(64),
};
const manifest = { kind: "postgres", targetTime: time, availableBytes: 1000, chain: [part] };
const report = {
  dryRun: true, ready: true, availableBytes: 1000, requiredBytes: 96, segments: 1,
  checks: ["Backup chain", "Checksums", "Coverage", "Restore time", "Free space"]
    .map(label => ({ label, passed: true, detail: secret })),
};
const pitr = ["pitr", "--dry-run"];

function fixture(t, reply) {
  const log = [];
  const fetch = t.mock.method(globalThis, "fetch", async () => typeof reply === "function" ? reply() : Response.json(reply));
  return {
    run(args, body = manifest, config = env) {
      const input = Readable.from([typeof body === "string" ? body : JSON.stringify(body)]);
      const command = createBackupCommand({ env: config, input, request: fetch, log: line => log.push(line) });
      return command.parseAsync(args, { from: "user" });
    },
    log,
    request() {
      assert.equal(fetch.mock.callCount(), 1);
      const [url, init] = fetch.mock.calls[0].arguments;
      assert.equal(init.redirect, "error");
      assert.equal(init.headers.Origin, origin);
      assert.equal(init.headers.Cookie, "switchyard_session=" + token);
      assert.equal(init.headers["Content-Type"], "application/json");
      assert.ok(init.signal instanceof AbortSignal);
      return { url, init };
    },
    count: () => fetch.mock.callCount(),
  };
}

function safeError(error) {
  assert.ok(error instanceof UserError);
  assert.ok(!error.message.includes(token));
  assert.ok(!error.message.includes(secret));
  return true;
}

test("backup and dr require --dry-run and reject write commands", async () => {
  for (const [args, match] of [
    [["pitr"], /--dry-run/],
    [["rotations", "cutover"], /too many arguments/],
    [["pitr", "--restore"], /error/],
  ]) {
    const command = createBackupCommand({ env });
    assert.equal(command.name(), "backup");
    assert.equal(command.alias(), "dr");
    for (const sub of command.commands) sub.exitOverride().configureOutput({ writeErr: () => {} });
    await assert.rejects(command.parseAsync(args, { from: "user" }), match);
  }
});

for (const [command, expected] of [
  ["schedules", "postgres invoices | 0 4 * * MON UTC | keep 7 | enabled | verified"],
  ["rotations", "BACKUP_SIGNING | verified | active version 3"],
]) {
  test(`backup ${command} only displays status fields, ignoring audit data and extra keys`, async t => {
    const f = fixture(t, {
      schedules: [{ ...schedule, password: secret }], rotations: [{ ...rotation, value: secret }],
      audit: [{ metadata: secret }],
    });
    await f.run([command]);
    const { url, init } = f.request();
    assert.equal(url, origin + "/api/dr-backups");
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    assert.deepEqual(f.log, [expected]);
  });
}

test("backup handles empty schedules and rotation history", async t => {
  const f = fixture(t, { schedules: [], rotations: [] });
  await f.run(["schedules"]);
  await f.run(["rotations"]);
  assert.deepEqual(f.log, ["No backup schedules.", "No managed key rotations."]);
});

test("PITR posts only the manifest to the dry-run endpoint and omits server free text", async t => {
  const f = fixture(t, report);
  await f.run(pitr);
  const { url, init } = f.request();
  assert.equal(url, origin + "/api/dr-backups/pitr");
  assert.equal(init.method, "POST");
  assert.deepEqual(JSON.parse(init.body), manifest);
  assert.match(f.log.join("\n"), /Need 96 bytes.*1000 available.*\nPASS  Backup chain[\s\S]*No data was restored/);
  assert.ok(!f.log.join("\n").includes(secret));
});

test("failed readiness checks yield a nonzero CLI error and safe diagnostics", async t => {
  const f = fixture(t, { ...report, ready: false, checks: report.checks.map(c => ({ ...c, passed: c.label !== "Coverage" })) });
  await assert.rejects(f.run(pitr), /Restore checks failed/);
  assert.ok(f.log.includes("FAIL  Coverage"));
  assert.ok(!f.log.join("\n").includes(secret));
});

test("PITR rejects malformed, oversized or extraneous input without transmitting or logging it", async t => {
  const f = fixture(t, report);
  for (const body of [
    secret, " ".repeat(128 * 1024) + JSON.stringify(manifest), null, { ...manifest, chain: [] },
    { ...manifest, password: secret }, { ...manifest, chain: [{ ...part, token: secret }] },
    { ...manifest, chain: [{ ...part, id: "../" + secret }] }, { ...manifest, availableBytes: -1 },
    JSON.stringify(manifest).replace('{"kind"', '{"__proto__":{},"kind"'),
  ]) await assert.rejects(f.run(pitr, body), safeError);
  assert.equal(f.count(), 0);
  assert.deepEqual(f.log, []);
});

test("only a trusted HTTPS origin and a sealed session value can initiate a request", async t => {
  const f = fixture(t, {});
  for (const url of [
    "", "https://localhost", "https://[::1]", "https://127.0.0.1", "https://10.0.0.1", "https://0xa9fea9fe",
    "https://metadata.google.internal", "file:///etc/passwd", "http://dashboard.example.test", "https://user:" + secret + "@example.test",
    origin + "/x/..", origin + "?q=" + secret, origin + "#fragment", origin + "\\malicious.test",
  ]) await assert.rejects(f.run(["rotations"], null, { ...env, SWITCHYARD_DASHBOARD_URL: url }), safeError);
  for (const cookie of [undefined, "", token + "\n", token + "\r\nX-Also: " + secret, token + "; foo=bar"]) {
    await assert.rejects(f.run(["rotations"], null, { ...env, SWITCHYARD_SESSION_COOKIE: cookie }), safeError);
  }
  await assert.rejects(f.run(["rotations"], null, { ...env, NODE_TLS_REJECT_UNAUTHORIZED: "0" }), safeError);
  assert.equal(f.count(), 0);
});

for (const status of [302, 307, 400, 401, 403, 500]) {
  test(`HTTP ${status} never forwards a session or prints the body`, async t => {
    const f = fixture(t, () => new Response(secret + token, { status, headers: { Location: "https://other.test/" } }));
    await assert.rejects(f.run(pitr), safeError);
    f.request();
    assert.deepEqual(f.log, []);
  });
}

test("transport, parser and stream errors are redacted", async t => {
  let reply;
  const f = fixture(t, () => reply());
  for (reply of [
    () => { throw new Error(secret + token); },
    () => new Response(secret + token),
    () => new Response(" ".repeat(1024 * 1024) + JSON.stringify({ schedules: [] })),
    () => new Response(new ReadableStream({ start(controller) { controller.error(new Error(secret + token)); } })),
  ]) await assert.rejects(f.run(["schedules"]), safeError);
  assert.deepEqual(f.log, []);
});

test("rejects terminal controls, session reflection and inconsistent reports before any output", async t => {
  let data;
  const f = fixture(t, () => Response.json(data));
  for (const [args, bad] of [
    [["schedules"], { schedules: [schedule, { ...schedule, target: "\x1b[31m" + secret }] }],
    [["schedules"], { schedules: [{ ...schedule, target: token }] }],
    [["rotations"], { rotations: [{ ...rotation, stage: secret }] }],
    [["rotations"], { rotations: [{ ...rotation, name: "KEY\n" + secret }] }],
    [pitr, { ...report, dryRun: false }], [pitr, { ...report, ready: false }],
    [pitr, { ...report, checks: [] }], [pitr, { ...report, checks: report.checks.map(c => ({ ...c, label: secret })) }],
    [pitr, { ...report, requiredBytes: secret }],
  ]) {
    data = bad;
    await assert.rejects(f.run(args), safeError);
  }
  assert.deepEqual(f.log, []);
});
