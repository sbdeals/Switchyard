import { getComputeRouter } from "@/lib/compute-router";
import { wireJson, wireRequest } from "@/lib/wire-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return wireRequest(request, ({ query, project }) => {
    if (query.has("projectId") || query.has("environmentId")) {
      const scope = project(query.get("projectId"));
      if (scope instanceof Response) return scope;
    }
    return wireJson(getComputeRouter().getStatus());
  });
}
