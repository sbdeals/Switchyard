import { recordActivity } from "@/agent/lib/core/activity";
import { answer, bodyOf, forOwner, nameOfOwner } from "@/agent/lib/core/route";
import { letIn } from "@/agent/lib/kits/films";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** `{ "code": "330 766" }`: the six digits that a television shows. */
export const POST = (request: Request) => forOwner(request, async (owner) => {
  await letIn(String((await bodyOf(request)).code ?? ""));
  recordActivity({ actor: { kind: "owner", name: nameOfOwner(owner) }, action: "kit.screen", title: "Let a screen in to watch the films", target: { kind: "kit", id: "home", name: "Home" }, result: "done" });
  return answer({ ok: true });
});
