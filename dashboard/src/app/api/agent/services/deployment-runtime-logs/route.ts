import { unstable_rethrow } from "next/navigation";
import { apiSessionFailure } from "@/agent/lib/api-auth";
import { loadWorkspace } from "@/agent/lib/dokploy";
import { readDeploymentRuntimeLogs } from "@/agent/lib/docker";
import { deploymentForService } from "@/agent/lib/deployment-selection";
import {
  deploymentRuntimeWindow,
  type DeploymentRuntimeResult,
} from "@/agent/lib/deployment-runtime-logs";
import { serviceLogSecrets } from "@/agent/lib/deployment-log-secrets";
import { redactDeploymentRuntimeLines } from "@/agent/lib/deployment-runtime-redaction";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const serviceId = params.get("serviceId");
  const deploymentId = params.get("deploymentId");
  if (!serviceId || !deploymentId || !/^[\w-]{1,128}$/.test(serviceId) || !/^[\w-]{1,128}$/.test(deploymentId)) {
    return Response.json({ error: "Invalid service or deployment." }, { status: 400, headers });
  }

  try {
    // The user's visible service and deployment are resolved on every request.
    // Never accept a container id, appName, log path, or time bound from a client.
    const { services } = await loadWorkspace({ includeRuntime: false, serviceIds: [serviceId] });
    const deployment = deploymentForService(services, serviceId, deploymentId);
    const service = services.find((candidate) => candidate.id === serviceId);
    if (!service || !deployment) {
      return Response.json({ error: "Deployment unavailable.", code: "forbidden" }, { status: 403, headers });
    }
    const window = deploymentRuntimeWindow(service.deployments ?? [], deploymentId);
    const unavailable = (message: string) => Response.json({
      lines: [], live: false, truncated: false, message,
      since: window?.since ?? null, until: window?.until ?? null,
    } satisfies DeploymentRuntimeResult, { headers });
    if (service.serverId !== null) {
      return unavailable(service.serverId
        ? "Runtime logs for a remote Dokploy server are unavailable through this dashboard's local Docker socket."
        : "The deployment server is unknown, so this dashboard cannot safely select a Docker engine for its logs.");
    }
    if (!window) return unavailable("This deployment has no reliable start time, so its runtime logs cannot be isolated.");
    if (["error", "failed", "cancelled", "canceled"].includes(deployment.status) && window.until === null && window.containersUntil === null) {
      return unavailable("This failed deployment has no finish time. Its container logs cannot be safely separated from later restarts.");
    }
    const result = await readDeploymentRuntimeLogs(service.appName, window, new Set([service.appName]), request.signal);
    const secrets = [...serviceLogSecrets(service), ...(result.secrets ?? [])];
    const lines = redactDeploymentRuntimeLines(result.lines, secrets);
    const message = result.containers === 0
      ? "No retained containers were created for this deployment. It may have failed before startup, reused existing containers, or Docker may have removed its old tasks."
      : lines.length > 0 ? null
      : result.truncated ? "Nothing to show here. Older and very long lines are left out."
      : "No runtime logs were recorded in this deployment's time window.";
    return Response.json({
      lines, live: window.live, truncated: result.truncated, message,
      since: window.since, until: window.until,
    } satisfies DeploymentRuntimeResult, { headers });
  } catch (error) {
    const denied = apiSessionFailure(error);
    if (denied) return denied;
    unstable_rethrow(error);
    return Response.json({ error: "Deployment runtime logs unavailable.", code: "unavailable" }, { status: 503, headers });
  }
}
