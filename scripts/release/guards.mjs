// Shared by the unprivileged release check and the jobs that can upload files.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { channelForTag } from "./channel.mjs";

const repository = "sbdeals/switchyard";
const canonical = name => typeof name === "string" && name.toLowerCase() === repository;

// Every candidate must have a full push run in this repository at this SHA.
// A tag push can have a null head_branch. Both CI workflows include the full
// ref in their push run name so a beta tag is unambiguous even in that case.
export function testRun(tag, sha, runs) {
  const refs = channelForTag(tag) === "beta"
    ? ["refs/tags/" + tag, "refs/heads/beta", "refs/heads/main"]
    : ["refs/heads/main"];
  const candidates = runs.filter(run =>
    run.event === "push" && run.head_sha === sha && canonical(run.repository?.full_name) &&
    canonical(run.head_repository?.full_name) && Number.isSafeInteger(run.id));
  for (const ref of refs) {
    const run = candidates.find(item => item.display_title === "Test " + ref &&
      (ref.startsWith("refs/tags/") || item.head_branch === ref.slice("refs/heads/".length)));
    if (run) return run;
  }
  return null;
}

// The commits endpoint needs the full refs/tags/ prefix to resolve the tag unambiguously.
// A deleted or force-moved tag must not publish bytes from the earlier run.
export function requireCurrentTag(tag, sha, resolve) {
  channelForTag(tag);
  if (!/^[a-f0-9]{40}$/.test(sha) || resolve("refs/tags/" + tag) !== sha) {
    throw new Error("The release tag no longer points to this commit");
  }
}

// electron-builder accepts either a prefixed tag or a bare version. Reject
// ambiguous results and re-check the original draft ID on partial reruns.
export function draftId(tag, releases, expected) {
  const beta = channelForTag(tag) === "beta";
  const matches = releases.filter(item => item.tag_name === tag || item.tag_name === tag.slice(1));
  if (matches.length === 0 && expected === "find") return "";
  const [release] = matches;
  if (matches.length !== 1 || release.tag_name !== tag || !Number.isSafeInteger(release.id) ||
      release.draft !== true || release.prerelease !== beta) {
    throw new Error("Expected one unpublished draft for " + tag + " with prerelease=" + beta);
  }
  const id = String(release.id);
  if (expected !== "find" && expected !== "created" && id !== expected) {
    throw new Error("The release draft changed since it was created");
  }
  return id;
}

// GitHub can acknowledge creation before the draft appears in the releases list.
// Retry only that absence. A mismatched, duplicate or published release must fail immediately.
export async function readDraftId(tag, expected, list, wait = delay) {
  if (expected === "created") {
    for (const ms of [1000, 2000, 4000, 8000, 16000]) {
      const id = draftId(tag, list(), "find");
      if (id) return id;
      await wait(ms);
    }
  }
  return draftId(tag, list(), expected);
}

export function helperImage(tag, kind, source) {
  const channel = channelForTag(tag);
  if (kind !== "engine" && kind !== "voice") throw new Error("Unknown helper");
  const matches = [...source.matchAll(/"ghcr\.io\/sbdeals\/switchyard:(?:engine|voice)-[0-9]+"/g)];
  if (matches.length !== 1 || !matches[0][0].includes(":" + kind + "-")) throw new Error("Missing or ambiguous " + kind + " tag");
  const pinned = matches[0][0].slice(1, -1);
  return channel === "beta" ? pinned + "-" + tag.slice(1) : pinned;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { GITHUB_REF_NAME: tag, GITHUB_REPOSITORY: repo, GITHUB_SHA: sha } = process.env;
    if (!canonical(repo)) throw new Error("Release jobs require the upstream repository");
    const [, , operation, expected] = process.argv;
    if (operation === "draft" || operation === "tag") {
      requireCurrentTag(tag, sha, ref => execFileSync("gh", ["api", "repos/" + repo + "/commits/" + ref, "--jq", ".sha"],
        { encoding: "utf8" }).trim());
    }
    if (operation === "test-run") {
      const run = testRun(tag, sha, JSON.parse(readFileSync(0, "utf8")).workflow_runs);
      if (run) {
        const status = run.status === "completed" ? run.conclusion : "running";
        console.log(status + " https://github.com/" + repo + "/actions/runs/" + run.id);
      }
    } else if (operation === "helpers") {
      for (const [kind, dir] of [["engine", "models"], ["voice", "voice"]]) {
        const source = readFileSync(new URL("../../dashboard/src/agent/lib/" + dir + "/box.ts", import.meta.url), "utf8");
        console.log(kind + "=" + helperImage(tag, kind, source));
      }
    } else if (operation === "draft") {
      console.log(await readDraftId(tag, expected, () => {
        const pages = execFileSync("gh", ["api", "--paginate", "--slurp", "repos/" + repo + "/releases?per_page=100"],
          { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
        return JSON.parse(pages).flat();
      }));
    } else if (operation !== "tag") {
      throw new Error("Unknown release guard");
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
