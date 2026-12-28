import { agentApi, body, json, supervisor, turnInput } from "@/lib/agent-runtime/api";

export const runtime = "nodejs";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return agentApi(request, async (principal) => {
    const { id } = await context.params;
    const input = turnInput(await body(request));
    return json(await (await supervisor(principal)).turn(id, input, request.signal));
  });
}
