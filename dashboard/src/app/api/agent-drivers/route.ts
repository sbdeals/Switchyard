import { agentApi, identity, json } from "@/lib/agent-runtime/api";
import { listDrivers } from "@/lib/agent-runtime/drivers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return agentApi(request, async () => json({ drivers: await listDrivers((await identity()).actor) }));
}
