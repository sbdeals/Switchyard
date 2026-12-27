import { agentApi, identity, json } from "@/lib/agent-runtime/api";
import { preference } from "@/lib/ai-connections/runtime";
import { listDrivers } from "@/lib/agent-runtime/drivers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return agentApi(request, async (principal) => {
    const { actor, canEdit, canManage, connectionOrg } = await identity(principal);
    const choice = canManage && connectionOrg ? await preference(connectionOrg) : undefined;
    return json({ drivers: await listDrivers(actor, canEdit, request.signal), preference: choice });
  });
}
