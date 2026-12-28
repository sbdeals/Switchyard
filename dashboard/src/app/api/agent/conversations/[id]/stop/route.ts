import { answer, bodyOf, forOwner } from "@/agent/lib/core/route";
import { stopAnswer, stopHelper } from "@/agent/lib/assistant/engine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The whole conversation, or `helper`: only that one. */
export const POST = (request: Request, { params }: { params: Promise<{ id: string }> }) => forOwner(request, async () => {
  const [{ id }, { helper }] = [await params, await bodyOf(request)];
  await (typeof helper === "string" ? stopHelper(id, helper) : stopAnswer(id));
  return answer({ ok: true });
});
