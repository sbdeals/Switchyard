import { agentApi, checkedScope, checkGraphOrganization, checkSnapshot, json } from "@/lib/agent-runtime/api";
import { buildContextGraph } from "@/lib/context-graph/builder";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }) {
  return agentApi(request, async (principal, { environmentId, includeLogs }) => {
    const { projectId } = await context.params;
    if (includeLogs !== undefined && includeLogs !== "true" && includeLogs !== "false") {
      return json({ error: "Invalid log selection." }, 400);
    }
    const scope = checkedScope(principal, { projectId, environmentId });
    await checkGraphOrganization(principal, projectId);
    const graph = await buildContextGraph({ ...scope, includeLogs: includeLogs === "true" }, undefined, principal.secrets);
    checkSnapshot(principal, scope, graph);
    return json(graph);
  }, ["environmentId", "includeLogs"]);
}
