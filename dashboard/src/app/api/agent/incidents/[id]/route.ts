import { answer, bodyOf, forOwner, Refusal } from "@/agent/lib/core/route";
import { ignoreIncident } from "@/agent/lib/watch/incidents";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** `{ "ignored": true }`: the owner knows and doesn't want to hear more about it. */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return forOwner(request, async () => {
    const { ignored } = await bodyOf(request);
    if (typeof ignored !== "boolean") throw new Refusal("Say whether to ignore it.", 400);
    const incident = ignoreIncident(id, ignored);
    if (!incident) throw new Refusal("That problem isn't in the list anymore.", 404);
    return answer({ incident });
  });
}
