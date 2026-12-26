import { agentApi, body, decisionInput, json, supervisor } from "@/lib/agent-runtime/api";

export const runtime = "nodejs";

export async function POST(request: Request, context: { params: Promise<{ id: string; approvalId: string }> }) {
  return agentApi(request, async (principal) => {
    const { id, approvalId } = await context.params;
    const input = decisionInput(await body(request));
    return json(await (await supervisor(principal)).decide(id, approvalId, input));
  });
}
