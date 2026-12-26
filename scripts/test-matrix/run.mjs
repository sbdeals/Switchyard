#!/usr/bin/env node
import { checked, cleanupRegistry, makeRunId, parseArgs, runCommand, targets, usage } from "./lib.mjs";
import { createReport, writeReports } from "./report.mjs";
import { windowsDocker } from "./targets/windows-docker.mjs";
import { cursorCloud } from "./targets/cursor-cloud.mjs";
import { gcp } from "./targets/gcp.mjs";

const runners = { "windows-docker": windowsDocker, "cursor-cloud": cursorCloud, gcp };

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage);
    return 0;
  }
  const startedAt = new Date().toISOString();
  const runId = makeRunId();
  const registry = cleanupRegistry();
  try {
    // Detached CI checkouts have a commit but no local branch.
    let branch = options.branch;
    if (!branch) {
      const git = args => checked(runCommand, "git", args, { signal: registry.signal }).catch(() => "");
      branch = await git(["branch", "--show-current"]) || await git(["rev-parse", "HEAD"]);
    }
    const results = [];
    // Run the disposable overlay before retaining a dashboard on the same port.
    const selected = options.target !== "all" ? [options.target] :
      options.keepArtifacts ? ["cursor-cloud", "windows-docker", "gcp"] : targets;
    for (const target of selected) {
      if (registry.signal.aborted) {
        results.push({ target, status: "SKIPPED", checks: [], durationMs: 0, teardownVerified: null });
        continue;
      }
      console.log(`[${runId}] ${target}${options.dryRun ? " (plan)" : ""}`);
      const result = await runners[target]({ ...options, runId, branch }, { registry });
      results.push(result);
      for (const check of result.checks) {
        console.log(`  ${check.status}  ${check.name}${check.detail ? " — " + check.detail : ""}`);
      }
      console.log(`  ${target} ${result.status}`);
      if (result.remediation) console.error(`  ${result.remediation}`);
    }
    const report = createReport({
      runId, startedAt, finishedAt: new Date().toISOString(), branch: branch || "unknown",
      dryRun: options.dryRun, targets: results,
    });
    const files = await writeReports(report, options);
    console.log(`\n${report.summary.overall}  ${files.json}\n${files.markdown}`);
    if (registry.signal.aborted) return registry.signal.reason === "SIGINT" ? 130 : 143;
    return report.summary.overall === "PASS" || (options.dryRun && report.summary.overall === "SKIPPED") ? 0 : 1;
  } finally {
    registry.dispose();
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error.message);
  console.error(usage);
  process.exitCode = 2;
}
