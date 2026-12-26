import { isWorkerKind } from "@/lib/compute-router";
import { forbidden, invalid, isCost, wireJson, wireRequest } from "@/lib/wire-api";
import { getWireBusStore, isWireId } from "@/lib/wire-bus";
import { isRecord } from "@/lib/wire-bus/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return wireRequest(request, ({ body, project }) => {
    const { envelope, wireId, targetNodeId, estimatedCostMicroUsd, preferredWorkerKind } = body;
    if (!isRecord(envelope) || !isRecord(envelope.scope)) return invalid();
    const scope = project(envelope.scope.projectId);
    if (scope instanceof Response) return scope;
    const { environmentId } = envelope.scope;
    if (typeof environmentId !== "string") return invalid();
    if ((body.projectId !== undefined && body.projectId !== scope.projectId) ||
        !scope.environmentIds.includes(environmentId)) return forbidden();

    if (!isWireId(wireId) ||
        (targetNodeId !== undefined && !isWireId(targetNodeId)) ||
        (estimatedCostMicroUsd !== undefined && !isCost(estimatedCostMicroUsd)) ||
        (preferredWorkerKind !== undefined && !isWorkerKind(preferredWorkerKind))) return invalid();

    return wireJson(getWireBusStore().ingestEnvelope({
      envelope: { ...envelope, scope: { tenantId: scope.tenantId, projectId: scope.projectId, environmentId } },
      tenantId: scope.tenantId, environmentIds: scope.environmentIds,
      wireId, targetNodeId, estimatedCostMicroUsd, preferredWorkerKind,
    }));
  });
}
