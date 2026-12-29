import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { draftId, helperImage, readDraftId, requireCurrentTag, testRun } from "./guards.mjs";

const stable = "v1.2.1", beta = "v1.2.1-beta.1", sha = "1".repeat(40);
const repo = { full_name: "sbdeals/Switchyard" };
const run = {
  id: 42, event: "push", head_sha: sha, head_repository: repo, repository: repo,
  status: "completed", conclusion: "success",
};
const mainRun = { ...run, head_branch: "main", display_title: "Test refs/heads/main" };
const betaRun = { ...run, head_branch: "beta", display_title: "Test refs/heads/beta" };
const tagRun = { ...run, head_branch: null, display_title: "Test refs/tags/" + beta };

test("stable requires main, beta accepts its own push checks and never hides a failed tag run", () => {
  assert.equal(testRun(stable, sha, [mainRun]), mainRun);
  assert.equal(testRun(stable, sha, [betaRun, tagRun]), null);
  for (const item of [mainRun, betaRun, tagRun]) assert.equal(testRun(beta, sha, [item]), item);
  const failure = { ...tagRun, conclusion: "failure" };
  assert.equal(testRun(beta, sha, [mainRun, betaRun, failure]), failure);
  assert.equal(testRun("v1.2.1-beta.2", sha, [tagRun]), null);
});

test("a fork, PR, manual run, different branch or different SHA cannot authorize publication", () => {
  const fork = { full_name: "other/Switchyard" };
  for (const change of [
    { event: "pull_request" }, { event: "workflow_dispatch" }, { event: "schedule" },
    { repository: fork }, { head_repository: fork }, { head_sha: "2".repeat(40) },
    { head_branch: "other" }, { display_title: "Test refs/heads/other" },
  ]) assert.equal(testRun(beta, sha, [{ ...mainRun, ...change }]), null);
  const cli = fileURLToPath(new URL("./guards.mjs", import.meta.url));
  const denied = spawnSync(process.execPath, [cli, "helpers"], {
    env: { ...process.env, GITHUB_REPOSITORY: fork.full_name, GITHUB_REF_NAME: beta }, encoding: "utf8",
  });
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /upstream/);
});

test("the guard verifies the tag's commit and fails closed if it moved or disappeared", () => {
  for (const tag of [stable, beta]) {
    requireCurrentTag(tag, sha, ref => {
      assert.equal(ref, "refs/tags/" + tag);
      return sha;
    });
  }
  assert.throws(() => requireCurrentTag(beta, sha, () => "2".repeat(40)), /no longer/);
  assert.throws(() => requireCurrentTag(beta, sha, () => { throw new Error("404"); }), /404/);
});

for (const tag of [stable, beta]) {
  test(tag + " only reuses a matching unpublished draft and keeps its ID", () => {
    const draft = { tag_name: tag, draft: true, prerelease: tag === beta, id: 123 };
    assert.equal(draftId(tag, [], "find"), "");
    for (const mode of ["find", "created", "123"]) assert.equal(draftId(tag, [draft], mode), "123");
    for (const bad of [
      [{ ...draft, draft: false }],
      [{ ...draft, prerelease: !draft.prerelease }],
      [draft, draft],
      [draft, { ...draft, tag_name: tag.slice(1) }],
    ]) {
      for (const mode of ["find", "123"]) assert.throws(() => draftId(tag, bad, mode), /unpublished draft/);
    }
    assert.throws(() => draftId(tag, [], "123"), /unpublished draft/);
    assert.throws(() => draftId(tag, [draft], "999"), /changed/);
  });
}

test("only a newly created draft can wait for the releases list to catch up", async () => {
  const draft = { tag_name: beta, draft: true, prerelease: true, id: 123 };
  const waits = [];
  const wait = async ms => waits.push(ms);
  const pages = [[], [], [draft]];
  assert.equal(await readDraftId(beta, "created", () => pages.shift(), wait), "123");
  assert.deepEqual(waits, [1000, 2000]);
  waits.length = 0;
  assert.equal(await readDraftId(beta, "find", () => [], wait), "");
  await assert.rejects(readDraftId(beta, "123", () => [], wait), /unpublished draft/);
  for (const rows of [[draft, draft], [{ ...draft, draft: false }], [{ ...draft, prerelease: false }]]) {
    await assert.rejects(readDraftId(beta, "created", () => rows, wait), /unpublished draft/);
  }
  assert.deepEqual(waits, []);
  await assert.rejects(readDraftId(beta, "created", () => [], wait), /unpublished draft/);
  assert.equal(waits.length, 5);
});

test("published betas have isolated helper tags while local builds retain their defaults", () => {
  const read = path => readFileSync(new URL("../../dashboard/" + path, import.meta.url), "utf8");
  const dockerfile = read("Dockerfile");
  for (const [name, dir] of [["engine", "models"], ["voice", "voice"]]) {
    const source = read("src/agent/lib/" + dir + "/box.ts");
    const variable = "SWITCHYARD_" + name.toUpperCase() + "_IMAGE";
    const pinned = helperImage(stable, name, source);
    assert.ok(source.includes('process.env.' + variable + ' || "' + pinned + '"'));
    assert.ok(dockerfile.includes("ARG " + variable + '=""'));
    assert.ok(dockerfile.includes(variable + "=$" + variable));
    assert.equal(helperImage(beta, name, source), pinned + "-1.2.1-beta.1");
    assert.throws(() => helperImage(beta, name, ""), /Missing/);
    assert.throws(() => helperImage(beta, name, source + source), /ambiguous/);
  }
});
