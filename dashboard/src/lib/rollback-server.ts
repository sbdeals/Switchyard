import "server-only";
import { z } from "zod";
import {
  applicationScope, checkServiceDetail, request, rollbackToDeployment,
} from "./dokploy";
import { exclusive } from "./metadata-file";
import { emitProjectWebhook } from "./project-webhooks";
import { planRollback, type RollbackDeployment } from "./rollback";

const id = z.string().regex(/^[\w-]{1,256}$/);
const input = z.strictObject({ serviceId: id, deploymentId: id, currentDeploymentId: id.optional() });

type ApplicationHistory = {
  applicationId: string;
  applicationStatus?: string;
  deployments?: (RollbackDeployment & { applicationId?: string })[];
};

/** Called only after the editor check. Resolve the snapshot from the authorized
 * application's fresh detail. Never take a rollback ID or image from a client. */
export async function rollbackApplication(tree: Parameters<typeof applicationScope>[0], body: unknown) {
  const parsed = input.safeParse(body);
  if (!parsed.success) {
    return { ok: false, code: "invalid", error: "Specify the application and deployment IDs." } as const;
  }
  const { serviceId, deploymentId, currentDeploymentId } = parsed.data;
  const scope = applicationScope(tree, serviceId);
  return exclusive(`rollback:${serviceId}`, async () => {
    const app = await request<ApplicationHistory>(`application.one?applicationId=${encodeURIComponent(serviceId)}`);
    checkServiceDetail("application", serviceId, scope, app);
    if (app.applicationId !== serviceId || app.deployments?.some((row) =>
      row.applicationId !== undefined && row.applicationId !== serviceId)) {
      return { ok: false, code: "forbidden", error: "Deployment unavailable for this application." } as const;
    }
    if (app.applicationStatus === "running") {
      return { ok: false, code: "busy", error: "Wait for the current deployment to finish before rolling back." } as const;
    }
    const plan = planRollback(app.deployments ?? [], deploymentId, currentDeploymentId);
    if (!plan.ok) return plan;
    await rollbackToDeployment(plan.rollbackId);
    // A delivery outage must never prompt a retry of an accepted rollback.
    await emitProjectWebhook(scope.projectId, "rollback", {
      serviceId, deploymentId, environmentId: scope.environmentId,
    }, scope.organizationId).catch(() => {});
    return { ok: true, deploymentId } as const;
  });
}
