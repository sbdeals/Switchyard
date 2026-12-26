import { agentApi, identity, json } from "@/lib/agent-runtime/api";
import { listDrivers } from "@/lib/agent-runtime/drivers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return agentApi(request, async (principal) => {
    const { actor, canEdit } = await identity(principal);
    return json({ drivers: await listDrivers(actor, canEdit) });
  });
}
