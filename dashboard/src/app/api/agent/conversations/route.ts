import { answer, forOwner } from "@/agent/lib/core/route";
import { listConversations } from "@/agent/lib/assistant/conversations";
import { getSettings } from "@/agent/lib/core/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (request: Request) => forOwner(request, () => {
  const { searchParams } = new URL(request.url);
  const asked = Number(searchParams.get("limit"));
  const limit = asked >= 1 && asked <= 10_000 ? Math.floor(asked) : 100;
  const found = listConversations({ limit: limit + 1 });
  const counts = new Map<string, number>();
  for (const { conversationId } of getSettings("memory").memories) {
    if (conversationId) counts.set(conversationId, (counts.get(conversationId) ?? 0) + 1);
  }
  const conversations = found.slice(0, limit).map((item) => ({ ...item, noteCount: counts.get(item.id) ?? 0 }));
  return answer({ conversations, more: found.length > limit });
});
