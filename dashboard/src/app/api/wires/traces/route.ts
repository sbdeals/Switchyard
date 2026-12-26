import { invalid, wireJson, wireRequest } from "@/lib/wire-api";
import { getWireBusStore, isDataClass, isHopStatus, isWireId } from "@/lib/wire-bus";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return wireRequest(request, ({ query, project }) => {
    const scope = project(query.get("projectId"));
    if (scope instanceof Response) return scope;

    const { projectId, ...access } = scope;
    const filters = ["status", "dataClass", "wireId", "limit"];
    if (query.has("connectionsFor")) {
      const serviceId = query.get("connectionsFor");
      if (!query.has("environmentId") || !isWireId(serviceId) || query.getAll("connectionsFor").length !== 1 ||
          filters.some(key => query.has(key))) return invalid();
      return wireJson({ wires: getWireBusStore().serviceWires(projectId, serviceId, access) });
    }

    if (filters.some((key) => query.getAll(key).length > 1)) return invalid();
    const status = query.get("status") ?? undefined;
    const dataClass = query.get("dataClass") ?? undefined;
    const wireId = query.get("wireId") ?? undefined;
    const limit = query.get("limit") ?? "50";
    if ((status !== undefined && !isHopStatus(status)) ||
        (dataClass !== undefined && !isDataClass(dataClass)) ||
        (wireId !== undefined && !isWireId(wireId)) ||
        !/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > 100) return invalid();

    return wireJson(getWireBusStore().tracePage(projectId, { ...access, status, dataClass, wireId, limit: Number(limit) }));
  });
}
