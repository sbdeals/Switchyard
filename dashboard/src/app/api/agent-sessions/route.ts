import { agentApi, body, checkedScope, driverId, json, supervisor } from "@/lib/agent-runtime/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return agentApi(request, async (principal, query) => {
    const scope = checkedScope(principal, query);
    const runtime = await supervisor(principal);
    return json({ sessions: await runtime.list(scope), preference: await runtime.preferred(scope) });
  }, ["projectId", "environmentId"]);
}

export async function POST(request: Request) {
  return agentApi(request, async (principal) => {
    const input = await body(request, ["projectId", "environmentId", "driverId"]);
    const scope = checkedScope(principal, input);
    const driver = input.driverId === undefined ? undefined : driverId(input.driverId);
    return json(await (await supervisor(principal)).create(scope, driver), 201);
  });
}
