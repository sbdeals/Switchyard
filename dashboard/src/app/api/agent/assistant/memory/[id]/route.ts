import { changeMemory, forgetMemory } from "@/agent/lib/assistant/memory";
import { answer, bodyOf, forOwner } from "@/agent/lib/core/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** `{ "text": "I open the shop at ten" }` */
export async function PATCH(request: Request, { params }: RouteContext<"/api/agent/assistant/memory/[id]">) {
  const { id } = await params;
  return forOwner(request, async () => answer(changeMemory(id, (await bodyOf(request)).text)));
}

export async function DELETE(request: Request, { params }: RouteContext<"/api/agent/assistant/memory/[id]">) {
  const { id } = await params;
  return forOwner(request, () => answer(forgetMemory(id)));
}
