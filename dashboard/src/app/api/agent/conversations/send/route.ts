import { answer, bodyOf, forOwner, Refusal } from "@/agent/lib/core/route";
import { ask } from "@/agent/lib/assistant/engine";
import { loadConversation } from "@/agent/lib/assistant/loaded";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const LONGEST = 60_000;

export const POST = (request: Request) => forOwner(request, async () => {
  const { conversationId, text, source, name } = await bodyOf(request);
  if (typeof text !== "string" || !text.trim()) throw new Refusal("There is nothing to send.");
  if (text.length > LONGEST) throw new Refusal("That is too long for one message. Send it in parts, or as a file.");
  const conversation = await ask({
    conversationId: typeof conversationId === "string" ? conversationId : null,
    text: text.trim(),
    source: source === "voice" ? "voice" : "chat",
    name: typeof name === "string" ? name.slice(0, 60) : undefined,
  });
  return answer(loadConversation(conversation.id));
});
