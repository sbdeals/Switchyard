/** Minimal, dependency-free Dokploy history shared with the CLI. */
export interface RollbackDeployment {
  deploymentId: string;
  createdAt: string;
  status: string;
  rollbackId?: string | null;
}

type RollbackFailure = {
  ok: false;
  code: "forbidden" | "unsuccessful" | "busy" | "ambiguous" | "changed" | "active" | "no_snapshot";
  error: string;
};

export type RollbackPlan<T extends RollbackDeployment> =
  | { ok: true; target: T; current: T; rollbackId: string }
  | RollbackFailure;

const succeeded = (row: RollbackDeployment) =>
  ["done", "success", "successful", "succeeded"].includes(row.status);
const validId = (id: unknown): id is string => typeof id === "string" && /^[\w-]{1,256}$/.test(id);

/**
 * Use the latest successful release even if a newer attempt failed. Dokploy
 * restores a retained registry image by rollbackId. Neither a commit message
 * nor a mutable image tag proves the old artifact is still available.
 */
export function planRollback<T extends RollbackDeployment>(
  deployments: readonly T[],
  deploymentId: string,
  currentDeploymentId?: string,
): RollbackPlan<T> {
  return rollbackPlanner(deployments)(deploymentId, currentDeploymentId);
}

/** Index once for the history list, which can render hundreds of shortcuts. */
export function rollbackPlanner<T extends RollbackDeployment>(deployments: readonly T[]) {
  const byId = new Map<string, T | null>();
  for (const row of deployments) {
    byId.set(row.deploymentId, byId.has(row.deploymentId) ? null : row);
  }
  const busy = deployments.some((row) => ["queued", "pending", "running", "building"].includes(row.status));
  const releases = deployments.filter(succeeded);
  const current = releases.reduce<T | null>((latest, row) =>
    !latest || Date.parse(row.createdAt) > Date.parse(latest.createdAt) ? row : latest, null);
  // Never guess ordering from the array when timestamps are missing or tied.
  const ambiguous = current && releases.some((row) =>
    !Number.isFinite(Date.parse(row.createdAt)) ||
    (row !== current && Date.parse(row.createdAt) === Date.parse(current.createdAt)));

  return (deploymentId: string, currentDeploymentId?: string): RollbackPlan<T> => {
    const target = byId.get(deploymentId);
    if (!target || !validId(deploymentId)) {
      return { ok: false, code: "forbidden", error: "Deployment unavailable for this application." };
    }
    if (!succeeded(target)) {
      return { ok: false, code: "unsuccessful", error: "Choose a successful deployment to restore." };
    }
    if (busy) {
      return { ok: false, code: "busy", error: "Wait for the current deployment to finish before rolling back." };
    }
    if (!current || !validId(current.deploymentId) || !byId.get(current.deploymentId) || ambiguous) {
      return { ok: false, code: "ambiguous", error: "Cannot identify the current release. Check the deployment history in Dokploy." };
    }
    if (currentDeploymentId !== undefined && current.deploymentId !== currentDeploymentId) {
      return { ok: false, code: "changed", error: "The current deployment changed. Review the new release before confirming." };
    }
    if (current === target) {
      return { ok: false, code: "active", error: "This is the latest successful deployment. Choose an earlier release." };
    }
    if (!validId(target.rollbackId)) {
      return {
        ok: false, code: "no_snapshot",
        error: "Dokploy retained no image for this deployment. Choose a release with a snapshot or enable registry rollbacks for future deployments.",
      };
    }
    return { ok: true, target, current, rollbackId: target.rollbackId };
  };
}
