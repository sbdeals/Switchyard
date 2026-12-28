import { unstable_rethrow } from "next/navigation";
import { apiSessionFailure } from "@/agent/lib/api-auth";
import { loadWorkspace } from "@/agent/lib/dokploy";
import { deploymentForService } from "@/agent/lib/deployment-selection";
import { readDeploymentNetworkLogs } from "@/agent/lib/deployment-network-logs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const serviceId = params.get("serviceId");
  const deploymentId = params.get("deploymentId");
  if (!serviceId || !deploymentId || !/^[\w-]{1,128}$/.test(serviceId) || !/^[\w-]{1,128}$/.test(deploymentId)) {
    return Response.json({ error: "Missing or invalid service or deployment." }, { status: 400, headers });
  }
  try {
    // Re-check visibility under the current user's Dokploy session for each poll.
    const { services } = await loadWorkspace({ includeRuntime: false, serviceIds: [serviceId] });
    const service = services.find((candidate) => candidate.id === serviceId);
    if (!service || !deploymentForService(services, serviceId, deploymentId)) {
      return Response.json({ error: "Deployment unavailable.", code: "forbidden" }, { status: 403, headers });
    }
    return Response.json(await readDeploymentNetworkLogs(service, deploymentId), { headers });
  } catch (error) {
    const denied = apiSessionFailure(error);
    if (denied) return denied;
    unstable_rethrow(error);
    return Response.json({ error: "HTTP request logs unavailable.", code: "unavailable" }, { status: 503, headers });
  }
}
