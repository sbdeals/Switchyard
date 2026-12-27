import type { AppDeployment } from "@/lib/dokploy";
import type { Release } from "./model";
import { validId } from "./validation";

function commitId(deployment: AppDeployment) {
  const sha = deployment.commit?.sha;
  return sha && /^[0-9a-f]{7,64}$/i.test(sha) ? sha.slice(0, 12) : null;
}

/** Dokploy registry images are authoritative. Only report a restorable snapshot
 * when the deployment still has a rollback handle in the current workspace. */
export function releaseSnapshots(deployments: readonly AppDeployment[]): Release[] {
  // A rollback must refer to the exact successful row the operator reviewed.
  // With duplicate IDs a lookup could instead select a failed build's handle.
  const ids = new Set<string>();
  const handles = new Set<string>();
  const ambiguous = new Set<string>();
  for (const { deploymentId, rollbackId } of deployments) {
    if (validId(rollbackId)) {
      if (handles.has(rollbackId)) ambiguous.add(rollbackId);
      handles.add(rollbackId);
    }
    if (!validId(deploymentId)) continue;
    if (ids.has(deploymentId)) return [];
    ids.add(deploymentId);
  }
  const completed = deployments
    .filter(item => item.status === "done" && validId(item.deploymentId) && Number.isFinite(Date.parse(item.createdAt)))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return completed.map((item, index) => {
    const current = index === 0;
    const activeCommit = commitId(completed[0]);
    const commit = commitId(item);
    const changes = activeCommit && commit
      ? activeCommit === commit ? "Another build of the same commit." : `Code changes from ${activeCommit} to ${commit}.`
      : "Code comparison unavailable.";
    return Object.freeze({
      id: item.deploymentId,
      createdAt: new Date(item.createdAt).toISOString(),
      commit, current, restorable: !current && validId(item.rollbackId) && !ambiguous.has(item.rollbackId),
      diff: current ? "Check the service to see what is running now." :
        `${index} release${index === 1 ? "" : "s"} earlier. ${changes} Settings and data stay unchanged.`,
    });
  });
}
