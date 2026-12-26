import { invalid, wireJson, wireRequest } from "@/lib/wire-api";
import { getWireBusStore, isDataClass, isHopStatus, isWireId } from "@/lib/wire-bus";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return wireRequest(request, ({ query, project }) => {
    const scope = project(query.get("projectId"));
    if (scope instanceof Response) return scope;

    const status = query.get("status") ?? undefined;
    const dataClass = query.get("dataClass") ?? undefined;
    const wireId = query.get("wireId") ?? undefined;
    const limit = query.get("limit") ?? "50";
    if ((status !== undefined && !isHopStatus(status)) ||
        (dataClass !== undefined && !isDataClass(dataClass)) ||
        (wireId !== undefined && !isWireId(wireId)) ||
        !/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > 100) return invalid();

    const { projectId, ...access } = scope;
    const filters = { ...access, status, dataClass, wireId, limit: Number(limit) };
    const store = getWireBusStore();
    return wireJson({
      traces: store.listTraces(projectId, filters),
      deadLetters: store.listDeadLetters(projectId, filters),
      summary: store.summary(projectId, filters),
    });
  });
}
