import { placeOfCall } from "@/agent/lib/assistant/engine";
import { isDoorToken } from "@/agent/lib/assistant/tokens";
import { toolLine } from "@/agent/lib/assistant/tool-line";
import { getSettings } from "@/agent/lib/core/settings";
import { gatewayRefusal, keyOf } from "@/agent/lib/gateway/entrance";
import { answerMcp } from "@/agent/lib/gateway/mcp";
import { activeBrain } from "@/agent/lib/models/brain";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const WAIT_MS = 10 * 60_000;

/** The tools of Switchyard's own assistant. Same rules, same log as for every other one. */
async function handle(request: Request): Promise<Response> {
  if (gatewayRefusal(request.headers) || !isDoorToken(keyOf(request.headers))) return Response.json({ error: "This key doesn't work." }, { status: 401 });
  return answerMcp(request, {
    actor: { kind: "assistant", name: getSettings("assistant").name }, access: "work", waitMs: WAIT_MS, onCall: placeOfCall, basic: (await activeBrain())?.options?.tools === "basic", line: toolLine,
  });
}

export { handle as GET, handle as POST, handle as DELETE };
