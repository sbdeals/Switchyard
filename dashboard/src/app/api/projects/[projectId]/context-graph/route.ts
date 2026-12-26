import { agentApi, checkedScope, json, query } from "@/lib/agent-runtime/api";
import { buildContextGraph } from "@/lib/context-graph/builder";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }) {
  return agentApi(request, async (principal) => {
    const { projectId } = await context.params;
    const { environmentId, includeLogs } = query(request, ["environmentId", "includeLogs"]);
    if (includeLogs !== undefined && includeLogs !== "true" && includeLogs !== "false") {
      return json({ error: "Invalid log selection." }, 400);
    }
    const scope = checkedScope(principal, { projectId, environmentId });
    return json(await buildContextGraph({ ...scope, includeLogs: includeLogs === "true" }));
  });
}
