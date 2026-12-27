import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import https from "node:https";
import { Readable } from "node:stream";
import test from "node:test";

import { createBackupCommand, UserError } from "../dist/lib.js";

const token = "protected-session-".repeat(3);
const origin = "https://dashboard.example.test:8443";
const env = { SWITCHYARD_SESSION_COOKIE: token, SWITCHYARD_DASHBOARD_URL: origin };
const invoke = (options, args = ["schedules"]) =>
  createBackupCommand({ env, ...options }).parseAsync(args, { from: "user" });

test("recovery rejects every private, special or mixed DNS result before sending a cookie", async t => {
  let answers;
  t.mock.method(dns, "lookup", async () => answers);
  const connect = t.mock.method(https, "request", () => { throw new Error(token); });
  for (const address of [
    "0.0.0.0", "127.0.0.1", "10.1.2.3", "172.20.0.3", "192.168.11.1", "100.64.7.1",
    "169.254.169.254", "168.63.129.16", "198.18.0.1", "::1", "fc00::1", "fd00::1", "fe80::1",
    "::ffff:10.0.0.1", "64:ff9b::a9fe:a9fe", "2002:7f00:1::", "2001:db8::1", "2001:4860::1%zone",
  ]) {
    answers = [{ address: "8.8.8.8" }, { address }];
    await assert.rejects(invoke({}), error => error instanceof UserError && !error.message.includes(token));
  }
  assert.equal(connect.mock.callCount(), 0);
});

test("invalid dashboard names and port zero fail before DNS resolution", async t => {
  const lookup = t.mock.method(dns, "lookup", async () => []);
  for (const host of ["bad-.test", "bad..test", "site.test:0", "dash.lan", "router.home.arpa"]) {
    const config = { ...env, SWITCHYARD_DASHBOARD_URL: "https://" + host };
    await assert.rejects(invoke({ env: config }), /trusted HTTPS/);
  }
  assert.equal(lookup.mock.callCount(), 0);
});

test("recovery pins a public DNS answer, verifies the original authority and refuses redirects", async t => {
  const log = [];
  const address = "2001:4860:4860::8888";
  const lookup = t.mock.method(dns, "lookup", async () => [{ address }]);
  let status = 200;
  const connect = t.mock.method(https, "request", (options, receive) => {
    const request = new EventEmitter();
    request.end = () => {
      const body = Readable.from([Buffer.from(JSON.stringify({ schedules: [] }))]);
      body.statusCode = status;
      body.headers = { location: "https://elsewhere.example.test/" + token };
      receive(body);
    };
    return request;
  });
  await invoke({ log: message => log.push(message) });
  assert.deepEqual(log, ["No backup schedules."]);
  assert.deepEqual(lookup.mock.calls[0].arguments, ["dashboard.example.test", { all: true }]);
  const [options] = connect.mock.calls[0].arguments;
  assert.equal(options.hostname, address);
  assert.equal(options.port, "8443");
  assert.equal(options.path, "/api/dr-backups");
  assert.equal(options.servername, "dashboard.example.test");
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(options.agent, false);
  assert.equal(options.headers.Origin, origin);
  assert.equal(options.headers.Host, "dashboard.example.test:8443");
  assert.equal(options.headers.Cookie, "switchyard_session=" + token);
  status = 307;
  await assert.rejects(invoke({}), error => error instanceof UserError && !error.message.includes(token));
  assert.equal(lookup.mock.callCount(), 2);
  assert.equal(connect.mock.callCount(), 2);
});

test("a broken audit chain or contradictory free-space report cannot produce a successful status", async () => {
  const log = [];
  const run = (response, options, args) => invoke({
    request: async () => Response.json(response), log: line => log.push(line), ...options,
  }, args);
  await assert.rejects(run({ schedules: [], auditIntact: false }), /invalid recovery response/);
  const time = "2026-05-01T01:00:00Z";
  const manifest = {
    kind: "postgres", targetTime: time, availableBytes: 1, chain: [{
      id: "base", type: "snapshot", parentId: null, start: time, end: time, bytes: 80,
      sha256: "a".repeat(64), observedSha256: "a".repeat(64),
    }],
  };
  const checks = ["Backup chain", "Checksums", "Coverage", "Restore time", "Free space"]
    .map(label => ({ label, passed: true }));
  await assert.rejects(run(
    { dryRun: true, ready: true, availableBytes: 1, requiredBytes: 96, segments: 1, checks },
    { input: Readable.from([JSON.stringify(manifest)]) }, ["pitr", "--dry-run"],
  ), /invalid recovery response/);
  assert.deepEqual(log, []);
});

test("backup argument errors never echo an accidentally pasted credential", async () => {
  for (const args of [[token], ["schedules", "--cookie=" + token], ["pitr", "--key=" + token]]) {
    let output = "";
    const command = createBackupCommand({ env });
    for (const cmd of [command, ...command.commands]) {
      cmd.exitOverride().configureOutput({ writeErr: line => { output += line; } });
    }
    await assert.rejects(command.parseAsync(args, { from: "user" }));
    assert.match(output, /switchyard backup/);
    assert.ok(!output.includes(token));
  }
});
