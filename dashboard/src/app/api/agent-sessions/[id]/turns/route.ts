import { agentApi, body, json, supervisor, turnInput } from "@/lib/agent-runtime/api";
import { acceptsTurnStream, streamTurn } from "@/lib/agent-runtime/turn-stream";

export const runtime = "nodejs";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return agentApi(request, async (principal) => {
    const { id } = await context.params;
    const input = turnInput(await body(request, undefined, 3 * 1024 * 1024));
    const runtime = await supervisor(principal);
    if (acceptsTurnStream(request)) return streamTurn(request, runtime, id, input);
    return json(await runtime.turn(id, input, request.signal));
  });
}
