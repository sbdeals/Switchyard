import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import https from "node:https";
import { Readable } from "node:stream";
import test from "node:test";
import { TOOLS } from "../dist/tools.js";

const list = TOOLS.find(tool => tool.name === "list_feature_flags");
const evaluate = TOOLS.find(tool => tool.name === "evaluate_feature_flag");
const token = "canary_dashboard_session_".repeat(2);
const origin = "https://dashboard.example.test:8443";
const scope = { projectId: "shop", environmentId: "prod" };
const flag = { key: "checkout.v2", enabled: true, percentage: 50, overrides: { prod: false, canary_other: true } };

function dashboard(t) {
  process.env.SWITCHYARD_DASHBOARD_URL = origin;
  process.env.SWITCHYARD_MCP_SESSION_COOKIE = token;
  const mock = {
    addresses: [{ address: "8.8.8.8" }], status: 200, data: { ...scope, flags: [flag] },
  };
  mock.lookup = t.mock.method(dns, "lookup", async () => mock.addresses);
  mock.connect = t.mock.method(https, "request", (options, receive) => {
    const request = new EventEmitter();
    request.end = () => {
      const body = Readable.from([Buffer.from(JSON.stringify(mock.data))]);
      body.statusCode = mock.status;
      body.headers = { location: "https://elsewhere.example.test/" + token };
      receive(body);
    };
    return request;
  });
  return mock;
}

async function value(tool, args) {
  const result = await tool.handler(args);
  assert.ok(!result.isError);
  assert.doesNotMatch(JSON.stringify(result), /canary/);
  return JSON.parse(result.content[0].text);
}

async function denied(tool, args) {
  const result = await tool.handler(args);
  assert.equal(result.isError, true);
  assert.doesNotMatch(JSON.stringify(result), /canary/);
}

test("only verified flag metadata for the selected scope enters MCP responses", async t => {
  const mock = dashboard(t);
  mock.data.SWITCHYARD_FLAGS = token;
  mock.data.flags = [{ ...flag, comments: token }];
  assert.equal(list.annotations.readOnlyHint, true);
  assert.equal(evaluate.annotations.readOnlyHint, true);
  assert.deepEqual(await value(list, scope), {
    ...scope, flags: [{ key: flag.key, enabled: true, percentage: 50, override: false }],
  });
  const input = { ...scope, key: flag.key, subject: "canary_subject" };
  assert.deepEqual(await value(evaluate, input), { ...scope, key: flag.key, value: false });
  mock.data.flags = [{ ...flag, overrides: { prod: true } }];
  assert.equal((await value(evaluate, input)).value, true);
  mock.data.flags[0].enabled = false;
  assert.equal((await value(evaluate, input)).value, false);
  assert.equal(mock.connect.mock.callCount(), 4);
  for (const { arguments: [options] } of mock.connect.mock.calls) {
    assert.equal(options.method, "GET");
    assert.equal(options.path, "/api/projects/shop/feature-flags?environmentId=prod");
    assert.equal(options.hostname, "8.8.8.8");
    assert.equal(options.servername, "dashboard.example.test");
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.headers.Origin, origin);
    assert.equal(options.headers.Cookie, "switchyard_session=" + token);
  }
});

test("percentage decisions are stable by subject and re-check the dashboard on each call", async t => {
  const mock = dashboard(t);
  mock.data.environmentId = null;
  const args = { projectId: scope.projectId, key: flag.key };
  const outcomes = new Set();
  for (let n = 0; n < 16; n++) {
    const input = { ...args, subject: "canary-" + n };
    const first = await value(evaluate, input);
    assert.deepEqual(await value(evaluate, input), first);
    outcomes.add(first.value);
  }
  assert.equal(mock.connect.mock.callCount(), 32);
  assert.equal(mock.connect.mock.calls[0].arguments[0].path, "/api/projects/shop/feature-flags");
  assert.deepEqual(outcomes, new Set([true, false]));
  await denied(evaluate, { ...args, key: "missing" });
  for (mock.status of [302, 401, 403, 500]) await denied(evaluate, args);
});

test("malformed scopes, extra arguments, insecure origins and recovery credentials never reach DNS", async t => {
  const mock = dashboard(t);
  for (const args of [{ projectId: "../canary" }, { ...scope, environmentId: " p " }, { ...scope, url: origin }]) {
    await denied(list, args);
  }
  for (const extra of [{ key: "constructor" }, { key: "one", subject: "" }, { key: flag.key, cookie: token }]) {
    await denied(evaluate, { ...scope, ...extra });
  }
  for (process.env.SWITCHYARD_DASHBOARD_URL of ["http://dashboard.example.test", "https://127.0.0.1", origin + "?canary"]) {
    await denied(list, scope);
  }
  process.env.SWITCHYARD_DASHBOARD_URL = origin;
  process.env.SWITCHYARD_SESSION_COOKIE = token;
  delete process.env.SWITCHYARD_MCP_SESSION_COOKIE;
  await denied(list, scope);
  assert.equal(mock.lookup.mock.callCount(), 0);
  process.env.SWITCHYARD_MCP_SESSION_COOKIE = token;
  mock.addresses.push({ address: "169.254.169.254" });
  await denied(list, scope);
  assert.equal(mock.connect.mock.callCount(), 0);
});

test("rejects wrong scope, duplicate keys, invalid flags, and oversized or credential-bearing data", async t => {
  const mock = dashboard(t);
  for (const changes of [
    { projectId: "canary" }, { environmentId: null }, { flags: [flag, flag] },
    { flags: [{ ...flag, enabled: 1 }] }, { flags: [{ ...flag, key: token }] },
    { flags: [{ ...flag, percentage: 101 }] }, { detail: "x".repeat(1024 * 1024) },
  ]) {
    mock.data = { ...scope, flags: [flag], ...changes };
    await denied(list, scope);
  }
});
