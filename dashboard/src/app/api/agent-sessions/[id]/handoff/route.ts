import { agentApi, body, driverId, json, supervisor } from "@/lib/agent-runtime/api";

export const runtime = "nodejs";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return agentApi(request, async (principal) => {
    const { id } = await context.params;
    const input = await body(request, ["driverId", "expectedDriverId"]);
    const driver = driverId(input.driverId);
    const expected = input.expectedDriverId === undefined ? undefined : driverId(input.expectedDriverId);
    return json(await (await supervisor(principal)).handoff(id, driver, expected));
  });
}
