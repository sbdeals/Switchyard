import { apiSessionFailure } from "@/agent/lib/api-auth";
import { unstable_rethrow } from "next/navigation";

import { rememberedAppNames } from "@/agent/lib/deployment-log-secrets";
import { inferEdges, loadWorkspace } from "@/agent/lib/dokploy";
import { redactServiceForClient } from "@/agent/lib/service-redaction";
import { buildServiceReferenceGraph } from "@/agent/lib/service-references";
import { withVolumeSizes } from "@/agent/lib/volume-usage.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const headers = { "Cache-Control": "private, no-store" };
  try {
    const query = new URL(request.url).searchParams;
    const requested = query.getAll("serviceId");
    if (requested.length > 100 || requested.some((id) => !id.trim() || id.length > 256 || /[\u0000-\u001f\u007f]/.test(id))) {
      return Response.json({ error: "Invalid service IDs." }, { status: 400, headers });
    }
    const serviceIds = requested.length ? [...new Set(requested)] : undefined;
    // Recheck ownership with the current user's project tree BEFORE fetching
    // details. Fast polls enrich only the requested services, never arbitrary IDs.
    const { services, projects } = await loadWorkspace(serviceIds ? { serviceIds } : undefined);
    if (serviceIds) return Response.json({ services: services.map(redactServiceForClient), serviceIds }, { headers });
    // One more request per service, so only on demand.
    const measured = query.has("volumes") ? await withVolumeSizes(projects, services) : projects;
    return Response.json({ services: services.map(redactServiceForClient), projects: measured, edges: inferEdges(services), graph: buildServiceReferenceGraph(services, rememberedAppNames) }, { headers });
  } catch (error) {
    const denied = apiSessionFailure(error);
    if (denied) return denied;
    unstable_rethrow(error);
    return Response.json({ error: "Workspace unavailable.", code: "unavailable" }, { status: 503, headers });
  }
}
