import { agentApi, body, checkedScope, driverId, json, query, supervisor } from "@/lib/agent-runtime/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return agentApi(request, async (principal) => {
    const scope = checkedScope(principal, query(request, ["projectId", "environmentId"]));
    return json({ sessions: await (await supervisor(principal)).list(scope) });
  });
}

export async function POST(request: Request) {
  return agentApi(request, async (principal) => {
    const input = await body(request, ["projectId", "environmentId", "driverId"]);
    const scope = checkedScope(principal, input);
    const driver = driverId(input.driverId);
    return json(await (await supervisor(principal)).create(scope, driver), 201);
  });
}
