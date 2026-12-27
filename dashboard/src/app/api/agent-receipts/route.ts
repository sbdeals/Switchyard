import { agentApi, checkedScope, json, supervisor } from "@/lib/agent-runtime/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return agentApi(request, async (principal, query) => {
    const scope = checkedScope(principal, query);
    return json({ receipts: await (await supervisor(principal)).receipts(scope) });
  }, ["projectId", "environmentId"]);
}
