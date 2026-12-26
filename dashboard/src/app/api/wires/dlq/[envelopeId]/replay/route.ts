import { invalid, wireJson, wireRequest } from "@/lib/wire-api";
import { getWireBusStore, isWireId } from "@/lib/wire-bus";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ envelopeId: string }> }) {
  const { envelopeId } = await context.params;
  return wireRequest(request, ({ body, project }) => {
    const scope = project(body.projectId);
    if (scope instanceof Response) return scope;
    if (!isWireId(envelopeId)) return invalid();

    // Replay only the original stored delivery. No client overrides of its
    // classification, routing, destination, idempotency key or payload.
    const { projectId, ...access } = scope;
    return wireJson(getWireBusStore().replayDeadLetter(projectId, envelopeId, access));
  });
}
