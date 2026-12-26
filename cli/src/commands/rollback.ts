import { Command } from "commander";

import { planRollback, type RollbackDeployment } from "../../../dashboard/src/lib/rollback.js";
import { loadConfig } from "../core/config.js";
import { UserError } from "../core/errors.js";
import { loadApplication } from "../core/link.js";
import { askConfirm } from "../core/prompts.js";
import { connectDeployClient, type DeployClient } from "./deploy.js";

interface RollbackFlags {
  service?: string;
  yes?: boolean;
}

export function createRollbackCommand(
  action: (deploymentId: string, flags: RollbackFlags) => Promise<void> = (id, flags) => rollback(id, flags),
): Command {
  return new Command("rollback")
    .description("Restore a previous successful deployment's retained registry image")
    .argument("<deployment-id>", "deployment ID from the application's history")
    .option("--service <name>", "application name or ID (default: linked service)")
    .option("--yes", "skip confirmation (required without a TTY)")
    .action(action);
}

export async function rollback(
  deploymentId: string,
  flags: RollbackFlags,
  client?: Pick<DeployClient, "request">,
  options: { directory?: string; log?: (line: string) => void; confirm?: typeof askConfirm } = {},
): Promise<void> {
  if (!flags.yes && !options.confirm && !process.stdin.isTTY) {
    throw new UserError("Review the target deployment and pass --yes to roll back without a TTY.");
  }
  if (!client) {
    const { config, path } = loadConfig();
    client = await connectDeployClient(config, path);
  }
  const log = options.log ?? console.log;
  const readPlan = async (currentDeploymentId?: string) => {
    const { applicationId, applicationStatus, deployments } = await loadApplication<{
      applicationStatus?: string;
      deployments: (RollbackDeployment & { applicationId?: string })[];
    }>(client, flags.service, options.directory);
    if (!Array.isArray(deployments) || deployments.some(row =>
      !row || typeof row.status !== "string" || typeof row.createdAt !== "string" ||
      (row.applicationId !== undefined && row.applicationId !== applicationId))) {
      throw new UserError("Could not verify this application's deployment history.");
    }
    if (applicationStatus === "running") {
      throw new UserError("Wait for the current deployment to finish before rolling back.");
    }
    const plan = planRollback(deployments, deploymentId, currentDeploymentId);
    if (!plan.ok) throw new UserError(plan.error);
    return { applicationId, current: plan.current.deploymentId, rollbackId: plan.rollbackId };
  };

  const plan = await readPlan();
  if (!flags.yes) {
    const confirm = options.confirm ?? askConfirm;
    if (!await confirm({
      message: `Roll back application ${JSON.stringify(plan.applicationId)} from ${plan.current} to ${deploymentId}?`,
      initialValue: false,
    })) {
      log("Nothing changed.");
      return;
    }
    // Recheck both the link and the snapshot in case either changed during the prompt.
    const fresh = await readPlan(plan.current);
    if (fresh.applicationId !== plan.applicationId || fresh.rollbackId !== plan.rollbackId) {
      throw new UserError("The application or snapshot changed. Review the target before retrying.");
    }
  }
  try {
    await client.request("rollback.rollback", { method: "POST", body: { rollbackId: plan.rollbackId } });
  } catch (error) {
    if (error instanceof UserError) throw error;
    throw new UserError("Could not confirm rollback. Check the deployment in Dokploy before retrying.");
  }
  log(`Requested rollback from ${plan.current} to ${deploymentId}.`);
}
