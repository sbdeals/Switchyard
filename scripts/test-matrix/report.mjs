import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export function createReport({
  runId, startedAt, finishedAt, branch, dryRun = false, targets,
  host = { platform: process.platform, arch: process.arch, node: process.version },
}) {
  const durationMs = Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt));
  if (!Number.isFinite(durationMs)) throw new Error("Expected ISO timestamps for the matrix run.");

  const summary = { total: targets.length, passed: 0, failed: 0, blocked: 0, skipped: 0 };
  for (const { status } of targets) {
    switch (status) {
      case "PASS": summary.passed++; break;
      case "FAIL": summary.failed++; break;
      case "BLOCKED": summary.blocked++; break;
      case "SKIPPED": summary.skipped++; break;
      default: throw new Error(`Unknown target status ${status}`);
    }
  }
  if (summary.failed) summary.overall = "FAIL";
  else if (summary.blocked) summary.overall = "BLOCKED";
  else if (summary.skipped || !summary.total) summary.overall = "SKIPPED";
  else summary.overall = "PASS";

  return {
    schemaVersion: "1.0.0", runId, startedAt, finishedAt, durationMs, branch, dryRun, host, summary, targets,
  };
}

// Keep command diagnostics and Git refs on one line, including in table cells.
function text(value) {
  return String(value ?? "").replace(/[\r\n]+/g, " ")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replace(/[\\`|*_[\]]/g, "\\$&");
}

function duration(ms) {
  if (ms == null) return "—";
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`;
}

export function renderMarkdown(report) {
  const { summary, host, targets } = report;
  const lines = [
    "# Switchyard test matrix",
    "",
    `**${summary.overall}** · ${report.dryRun ? "Dry run · " : ""}${duration(report.durationMs)}`,
    "",
    `**Run** ${text(report.runId)} · **Ref** ${text(report.branch)} · **Started** ${report.startedAt}`,
    "",
    `**Host** ${text(host.platform)} ${text(host.arch)} · Node ${text(host.node)}`,
    "",
    `**${summary.total} ${summary.total === 1 ? "target" : "targets"}** · ${summary.passed} passed · ${summary.failed} failed · ${summary.blocked} blocked · ${summary.skipped} skipped`,
    "",
    "| Target | Result | Duration | Teardown |",
    "| --- | --- | ---: | --- |",
  ];
  for (const { target, status, durationMs, teardownVerified } of targets) {
    const badge = teardownVerified == null ? "—" : teardownVerified ? "✅ Verified" : "❌ Unverified";
    lines.push(`| ${text(target)} | **${status}** | ${duration(durationMs)} | ${badge} |`);
  }
  for (const { target, vmName, port, commit, checks, remediation } of targets) {
    lines.push("", `## ${text(target)}`, "");
    const metadata = [
      vmName && `**VM** ${text(vmName)}`,
      port && `**Port** ${text(port)}`,
      commit && `**Commit** ${text(commit)}`,
    ].filter(Boolean);
    if (metadata.length) lines.push(metadata.join(" · "), "");
    if (remediation) lines.push(`> **Next step** ${text(remediation)}`, "");
    if (checks.length) {
      lines.push("| Check | Result | Duration | Details |", "| --- | --- | ---: | --- |");
      for (const { name, status, durationMs, detail } of checks) {
        lines.push(`| ${text(name)} | ${text(status)} | ${duration(durationMs)} | ${text(detail)} |`);
      }
    }
  }
  return lines.join("\n") + "\n";
}

export async function writeReports(report, { outDir = "test-matrix-artifacts", json, markdown } = {}) {
  const paths = {
    json: json ? resolve(json) : resolve(outDir, "report.json"),
    markdown: markdown ? resolve(markdown) : resolve(outDir, "report.md"),
  };
  const normalize = (p) => process.platform === "win32" ? p.toLowerCase() : p;
  if (normalize(paths.json) === normalize(paths.markdown)) {
    throw new Error("Choose different paths for --json and --markdown.");
  }

  const outputs = [
    [paths.json, JSON.stringify(report, null, 2) + "\n"],
    [paths.markdown, renderMarkdown(report)],
  ];
  for (const [path, contents] of outputs) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
  }
  return paths;
}
