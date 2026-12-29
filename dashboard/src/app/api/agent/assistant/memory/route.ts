import { addMemory, forgetMemory, memoryState, setMemoryEnabled } from "@/agent/lib/assistant/memory";
import { answer, bodyOf, forOwner, Refusal } from "@/agent/lib/core/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (request: Request) => forOwner(request, () => answer(memoryState()));

/** Consent is independent of switching on the assistant or saving a particular note. */
export const PATCH = (request: Request) => forOwner(request, async () =>
  answer(setMemoryEnabled((await bodyOf(request)).enabled)));

export const DELETE = (request: Request) => forOwner(request, async () => {
  if ((await bodyOf(request)).clearAll !== true) throw new Refusal("Confirm deletion of all saved notes.");
  return answer(forgetMemory());
});

/** `{ "kind": "owner", "text": "I open the shop at nine" }` */
export const POST = (request: Request) =>
  forOwner(request, async () => {
    const { kind, text, conversationId } = await bodyOf(request);
    return answer(addMemory(kind, text, conversationId));
  });
