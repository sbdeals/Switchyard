import { apiSessionFailure } from "@/agent/lib/api-auth";
import { unstable_rethrow } from "next/navigation";

import { loadWorkspace, readDeploymentLogs } from "@/agent/lib/dokploy";
import { deploymentForService } from "@/agent/lib/deployment-logs";
import { boundBuildLogs } from "@/agent/lib/deployment-build-logs";
import { redactDeploymentLog } from "@/agent/lib/deployment-log-redaction";
import { serviceLogSecrets } from "@/agent/lib/deployment-log-secrets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const serviceId = params.get("serviceId");
  const deploymentId = params.get("deploymentId");
  if (!serviceId || !deploymentId) {
    return Response.json({ error: "Missing service or deployment." }, { status: 400 });
  }
  if (![serviceId, deploymentId].every((id) => /^[a-zA-Z0-9_-]{1,256}$/.test(id))) {
    return Response.json({ error: "Invalid service or deployment." }, { status: 400 });
  }

  // Revalidate this user's workspace on every read; never share an allowlist
  // across sessions or accept a browser-supplied log path.
  let services;
  try {
    ({ services } = await loadWorkspace({ includeRuntime: false, serviceIds: [serviceId] }));
  } catch (error) {
    const denied = apiSessionFailure(error);
    if (denied) return denied;
    unstable_rethrow(error);
    return Response.json({ error: "Workspace unavailable.", code: "unavailable" }, { status: 503 });
  }
  const deployment = deploymentForService(services, serviceId, deploymentId);
  const service = services.find((item) => item.id === serviceId);
  if (!deployment || !service) {
    return Response.json({ error: "Deployment unavailable.", code: "forbidden" }, { status: 403 });
  }

  try {
    const logs = await readDeploymentLogs(deploymentId);
    if (typeof logs !== "string") throw new Error("Invalid build log response.");
    return Response.json(
      { logs: boundBuildLogs(redactDeploymentLog(logs, serviceLogSecrets(service))), status: deployment.status },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (error) {
    const denied = apiSessionFailure(error);
    if (denied) return denied;
    unstable_rethrow(error);
    return Response.json({ error: "Deployment logs unavailable.", code: "unavailable" }, { status: 503 });
  }
}
