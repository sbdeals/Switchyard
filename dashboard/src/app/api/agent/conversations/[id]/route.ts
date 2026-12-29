import { recordActivity } from "@/agent/lib/core/activity";
import { answer, bodyOf, forOwner, nameOfOwner, Refusal } from "@/agent/lib/core/route";
import { getConversation } from "@/agent/lib/assistant/conversations";
import { forgetConversation } from "@/agent/lib/assistant/forget";
import { loadConversation } from "@/agent/lib/assistant/loaded";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };
const gone = () => new Refusal("This conversation doesn't exist anymore.", 404);

export const GET = (request: Request, { params }: Context) => forOwner(request, async () => {
  const loaded = loadConversation((await params).id, new URL(request.url).searchParams.get("before") || undefined);
  if (!loaded) throw gone();
  return answer(loaded);
});

export const DELETE = (request: Request, { params }: Context) => forOwner(request, async (owner) => {
  const { id } = await params;
  if (!getConversation(id)) throw gone();
  const { keepMemories = false } = await bodyOf(request);
  if (typeof keepMemories !== "boolean") throw new Refusal("Choose whether to keep the saved notes.");
  await forgetConversation(id, keepMemories);
  // Not which one: its title is what was said.
  recordActivity({ actor: { kind: "owner", name: nameOfOwner(owner) }, action: "conversation.delete", title: "Deleted a conversation", result: "done" });
  return answer({ ok: true });
});
