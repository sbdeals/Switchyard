import { keyOf, gatewayRefusal, WRONG_KEY } from "@/agent/lib/gateway/entrance";
import { agentWithKey, noteWrongKey, wasTakenBack, type AgentKind } from "@/agent/lib/gateway/keys";
import { answerMcp, type Caller } from "@/agent/lib/gateway/mcp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const LONG_MS = 28 * 60_000;

/**
 * How long a call waits for the owner. The question stays open after that.
 * Claude Code in a terminal and Gemini CLI show what they wait for. Everything
 * else shows little or nothing, so it had better say soon that an OK is missing.
 * Codex can wait for the answer after that. It and Gemini CLI would soon give up
 * by themselves: only what the page writes for their own keys gives a call an hour.
 */
function patienceOf(kind: AgentKind, program: string): Pick<Caller, "waitMs" | "checkMs"> {
  if (/^claude-code\/\S+ \(cli\b/.test(program) || (kind === "gemini-cli" && /^(node|gemini)/i.test(program))) return { waitMs: LONG_MS };
  return { waitMs: 45_000, checkMs: kind === "codex" && /^codex/.test(program) ? LONG_MS : 0 };
}

const TAKEN_BACK = "The owner took this key back. They can make a new one in Switchyard under Settings, Other assistants.";

/** For the assistants the owner let in (Claude Code, Codex, ...). Friday comes through its own door. */
async function handle(request: Request): Promise<Response> {
  const refusal = gatewayRefusal(request.headers);
  const key = keyOf(request.headers) ?? "";
  const agent = refusal ? null : agentWithKey(key);
  if (!agent) {
    if (!refusal) noteWrongKey();
    const { status, error } = refusal ?? { status: 401, error: wasTakenBack(key) ? TAKEN_BACK : WRONG_KEY };
    return Response.json({ error }, { status, headers: { "Cache-Control": "no-store", ...(status === 401 ? { "WWW-Authenticate": "Bearer" } : {}) } });
  }
  return answerMcp(request, { actor: { kind: "agent", name: agent.name, keyId: agent.id }, access: agent.access, ...patienceOf(agent.kind, request.headers.get("user-agent") ?? "") });
}

export { handle as GET, handle as POST, handle as DELETE };
