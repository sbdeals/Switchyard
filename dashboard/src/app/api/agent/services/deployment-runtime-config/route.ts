import { unstable_rethrow } from "next/navigation";
import { apiSessionFailure } from "@/agent/lib/api-auth";
import { loadWorkspace } from "@/agent/lib/dokploy";
import { readCurrentSwarmConfiguration } from "@/agent/lib/docker";
import { deploymentForService } from "@/agent/lib/deployment-selection";
import type { DeploymentRuntimeConfigurationResult } from "@/agent/lib/deployment-runtime-config";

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
    // Resolve the engine target from the current user's visible workspace on
    // every request. No browser-provided appName or container identifier is used.
    const { services } = await loadWorkspace({ includeRuntime: false, serviceIds: [serviceId] });
    const service = services.find((candidate) => candidate.id === serviceId);
    if (!service || !deploymentForService(services, serviceId, deploymentId)) {
      return Response.json({ error: "Deployment unavailable.", code: "forbidden" }, { status: 403, headers });
    }
    const unavailable = (message: string) => Response.json({ configuration: null, message } satisfies DeploymentRuntimeConfigurationResult, { headers });
    if (service.serverId !== null) {
      return unavailable("Current Swarm settings require a verified local Dokploy service. Remote or unknown servers cannot be read through the local Docker socket.");
    }
    if (service.kind !== "application") {
      return unavailable("This service does not have a single application Swarm spec. Current settings are shown from Dokploy where available.");
    }
    const configuration = await readCurrentSwarmConfiguration(service.appName, new Set([service.appName]), request.signal);
    // Explicitly project the two fields; container specs, environment values,
    // registry credentials and all other inspection data stay server-side.
    return Response.json({
      configuration: configuration ? { replicas: configuration.replicas, restartPolicy: configuration.restartPolicy } : null,
      message: configuration ? null : "The current Swarm service is unavailable. It may not have been created yet.",
    } satisfies DeploymentRuntimeConfigurationResult, { headers });
  } catch (error) {
    const denied = apiSessionFailure(error);
    if (denied) return denied;
    unstable_rethrow(error);
    return Response.json({ error: "Current Swarm configuration unavailable.", code: "unavailable" }, { status: 503, headers });
  }
}
