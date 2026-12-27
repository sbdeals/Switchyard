import { agentApi, agentStore, body, checkedScope, identity, json } from "@/lib/agent-runtime/api";
import { forbidden } from "@/lib/agent-runtime/errors";
import { readAgentSettings, writeAgentSettings } from "@/lib/agent-runtime/preferences";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return agentApi(request, async (principal, query) => {
    const { projectId } = checkedScope(principal, query);
    const account = await identity(principal);
    if (!account.active) forbidden();
    return json(await readAgentSettings(agentStore(principal, account), projectId, account.canEdit));
  }, ["projectId"]);
}

export async function POST(request: Request) {
  return agentApi(request, async principal => {
    const input = await body(request, ["projectId", "name", "access", "revision", "toolRules"]);
    const { projectId } = checkedScope(principal, input);
    const account = await identity(principal);
    if (!account.active) forbidden();
    return json(await writeAgentSettings(agentStore(principal, account), projectId, account.canEdit, input));
  });
}
