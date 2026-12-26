import assert from "node:assert/strict";
import test from "node:test";

import { createRollbackCommand, rollback, UserError } from "../dist/lib.js";

const app = { applicationId: "app/1", name: "api" };
const old = { deploymentId: "old", status: "done", createdAt: "2026-11-01T00:00:00Z", rollbackId: "retained" };
const current = { deploymentId: "new", status: "done", createdAt: "2026-11-02T00:00:00Z" };
const next = { deploymentId: "next", status: "done", createdAt: "2026-11-03T00:00:00Z" };
const flags = { service: "api" };

function fixture() {
  const posts = [];
  const lines = [];
  const detail = { ...app, deployments: [old, current] };
  return {
    detail, posts, lines, log: line => lines.push(line),
    async request(path, init) {
      if (init) {
        posts.push({ path, ...init });
        return;
      }
      if (path === "project.all") return [{ environments: [{ applications: [app] }] }];
      if (path === "application.one?applicationId=app%2F1") return detail;
      assert.fail("Unexpected request");
    },
  };
}

test("rollback parses an explicit deployment and optional target and confirmation flags", async () => {
  let parsed;
  const command = createRollbackCommand(async (id, options) => { parsed = { id, options }; });
  await command.parseAsync(["old", "--service", "api", "--yes"], { from: "user" });
  assert.deepEqual(parsed, { id: "old", options: { ...flags, yes: true } });
});

for (const yes of [false, true]) {
  test(`rollback uses only the retained image from verified application history (--yes=${yes})`, async () => {
    const client = fixture();
    let prompted = false;
    const confirm = async ({ message, initialValue }) => {
      prompted = true;
      assert.match(message, /app\/1.*from new to old/);
      assert.equal(initialValue, false);
      return true;
    };
    await rollback("old", { ...flags, yes }, client, { confirm, log: client.log });
    assert.equal(prompted, !yes);
    assert.deepEqual(client.posts, [{ path: "rollback.rollback", method: "POST", body: { rollbackId: "retained" } }]);
    assert.deepEqual(client.lines, ["Requested rollback from new to old."]);
  });
}

test("rollback never posts on cancellation or a changed release or snapshot during confirmation", async () => {
  const cancelled = fixture();
  await rollback("old", flags, cancelled, { confirm: async () => false, log: cancelled.log });
  assert.deepEqual(cancelled.posts, []);
  assert.deepEqual(cancelled.lines, ["Nothing changed."]);
  for (const deployments of [[old, current, next], [{ ...old, rollbackId: "changed" }, current]]) {
    const client = fixture();
    const confirm = async () => {
      client.detail.deployments = deployments;
      return true;
    };
    await assert.rejects(rollback("old", flags, client, { confirm }), /changed/);
    assert.deepEqual(client.posts, []);
  }
});

test("rollback rejects foreign, failed, active, missing or unretained deployments and concurrent builds", async () => {
  for (const override of [
    { applicationId: "other" }, { applicationStatus: "running" }, { deployments: [current] }, { deployments: [old] },
    { deployments: [{ ...old, applicationId: "other" }, current] },
    { deployments: [{ ...old, status: "error" }, current] },
    { deployments: [{ ...old, rollbackId: null, commit: "abc123" }, current] },
    { deployments: [old, current, { ...next, status: "queued" }] },
  ]) {
    const client = fixture();
    Object.assign(client.detail, override);
    await assert.rejects(rollback("old", { ...flags, yes: true }, client), UserError);
    assert.deepEqual(client.posts, []);
  }
});

test("rollback errors do not echo the server response", async () => {
  for (const step of ["project.all", "application.one", "rollback.rollback"]) {
    const client = fixture();
    const request = async (path, init) => {
      if (path.startsWith(step)) throw new Error("synthetic-secret");
      return client.request(path, init);
    };
    await assert.rejects(rollback("old", { ...flags, yes: true }, { request }), error =>
      error instanceof UserError && !error.message.includes("synthetic"));
  }
});
