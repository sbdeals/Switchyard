import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { collectComposeIds, defaultConfig, needsRepair, parseContainerRows, repairComposeStacks } from "../dist/lib.js";

test("a finished job with zero containers reports only a queued repair", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "switchyard-repair-session-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const spawn = t.mock.method(childProcess, "spawn", (command, args) => {
    assert.equal(command, "docker");
    assert.equal(args[0], "ps");
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    });
    queueMicrotask(() => child.emit("close", 0));
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.endsWith("/sign-in/email")) return new Response("{}", { headers: { "set-cookie": "session=fixture; Max-Age=3600" } });
    if (url.endsWith("/project.all")) return Response.json([{ composeId: "demo" }]);
    if (url.endsWith("/compose.one?composeId=demo")) return Response.json({
      serverId: null, composeStatus: "done", name: "Demo", appName: "demo-stack",
    });
    assert.ok(url.endsWith("/compose.redeploy"));
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), { composeId: "demo" });
    return Response.json({});
  });
  const config = { ...defaultConfig(), adminEmail: "test@example.invalid", adminPassword: "fixture-only" };
  const output = [];
  const result = await repairComposeStacks(config, line => output.push(line), join(directory, "config.json"));
  assert.deepEqual(result, { checked: 1, repaired: ["Demo"], failures: [] });
  assert.equal(spawn.mock.callCount(), 1);
  assert.match(output.join("\n"), /redeployment queued/);
  assert.doesNotMatch(output.join("\n"), /succeed|success|re-?deployed|healthy/i);
});

test("optional compose repair shares the session across runs without signing in again", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "switchyard-repair-session-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = { ...defaultConfig(), adminEmail: "test@example.invalid", adminPassword: "fixture-only" };
  let signIns = 0;
  let reads = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.endsWith("/api/auth/sign-in/email")) {
      signIns++;
      return new Response("{}", { headers: { "set-cookie": "session=fixture; Max-Age=3600; HttpOnly" } });
    }
    assert.ok(url.endsWith("/api/project.all"));
    assert.equal(init.headers.Cookie, "session=fixture");
    reads++;
    return Response.json([]);
  });
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await repairComposeStacks(config, () => {}, join(directory, "config.json")), {
      checked: 0, repaired: [], failures: [],
    });
  }
  assert.equal(signIns, 1);
  assert.equal(reads, 2);
});

test("optional compose repair tolerates unavailable authentication", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "switchyard-repair-session-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", async () => { throw new Error("unreachable"); });
  const config = { ...defaultConfig(), adminEmail: "test@example.invalid", adminPassword: "fixture-only" };
  assert.deepEqual(await repairComposeStacks(config, () => {}, join(directory, "config.json")), {
    checked: 0, repaired: [], failures: [],
  });
});

test("repair surfaces a failed project list so up can warn about skipped stacks", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "switchyard-repair-session-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", async (url) => url.endsWith("/sign-in/email")
    ? new Response("{}", { headers: { "set-cookie": "session=fixture; Max-Age=3600" } })
    : new Response("Unavailable", { status: 503 }));
  const config = { ...defaultConfig(), adminEmail: "test@example.invalid", adminPassword: "fixture-only" };
  await assert.rejects(repairComposeStacks(config, () => {}, join(directory, "config.json")), /503/);
});

test("collectComposeIds finds ids at any nesting depth and dedupes", () => {
  const tree = [
    {
      name: "p1",
      environments: [
        { compose: [{ composeId: "aaa" }, { composeId: "bbb", extra: { composeId: "aaa" } }] },
      ],
    },
    { compose: [{ composeId: "ccc" }] },
    "noise",
    null,
    42,
  ];
  assert.deepEqual(collectComposeIds(tree).sort(), ["aaa", "bbb", "ccc"]);
});

test("collectComposeIds tolerates non-object roots", () => {
  assert.deepEqual(collectComposeIds(null), []);
  assert.deepEqual(collectComposeIds("x"), []);
  assert.deepEqual(collectComposeIds({ composeId: "" }), []);
});

test("needsRepair leaves a running stack alone, one-shot exits included", () => {
  assert.equal(
    needsRepair([
      { id: "a", state: "running" },
      { id: "b", state: "exited" },
    ]),
    false,
  );
});

test("needsRepair fires on the wedged-created pile even beside a running sibling", () => {
  // The observed VM-reset signature: one survivor running, the rest stuck in
  // "created" behind a crash-looping config reader.
  assert.equal(
    needsRepair([
      { id: "a", state: "running" },
      { id: "b", state: "created" },
    ]),
    true,
  );
});

test("needsRepair fires when nothing is running", () => {
  assert.equal(needsRepair([]), true);
  assert.equal(needsRepair([{ id: "a", state: "exited" }]), true);
  assert.equal(needsRepair([{ id: "a", state: "restarting" }]), true);
});

test("parseContainerRows parses the ID/State format and drops blank lines", () => {
  const rows = parseContainerRows("abc\trunning\n\n  def\tcreated\n\tcreated\n");
  assert.deepEqual(rows, [
    { id: "abc", state: "running" },
    { id: "def", state: "created" },
  ]);
});
