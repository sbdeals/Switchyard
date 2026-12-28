import { actAs } from "@/agent/lib/core/actor";
import { answer, bodyOf, forOwner, nameOfOwner } from "@/agent/lib/core/route";
import { changeAssistant } from "@/agent/lib/assistant/change";
import { currentAssistant } from "@/agent/lib/assistant/current";
import { removeAssistant } from "@/agent/lib/assistant/remove";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (request: Request) => forOwner(request, async () => answer(await currentAssistant()));

export const POST = (request: Request) => forOwner(request, async () => {
  const input = await bodyOf(request);
  if (input.on === true && process.env.SWITCHYARD_RECOVERY === "1") {
    return Response.json({ error: "Exit recovery mode before starting Agent." }, { status: 409 });
  }
  await changeAssistant(input);
  if (input.on === true) (await import("@/agent/lib/core/boot")).boot();
  return answer(await currentAssistant());
});

/** For good, with its memory. It goes on by itself: the job says how far it is. */
export const DELETE = (request: Request) => forOwner(request, (owner) => answer({ job: actAs({ kind: "owner", name: nameOfOwner(owner) }, removeAssistant) }, 202));
