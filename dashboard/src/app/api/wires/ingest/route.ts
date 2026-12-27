import { isMicroUsd, isWorkerKind } from "@/lib/compute-router";
import { forbidden, invalid, wireJson, wireRequest } from "@/lib/wire-api";
import { getWireBusStore, isWireId } from "@/lib/wire-bus";
import { isRecord } from "@/lib/wire-bus/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return wireRequest(request, ({ body, project }) => {
    const { envelope, wireId, targetNodeId, estimatedCostMicroUsd, preferredWorkerKind } = body;
    if (!isRecord(envelope) || !Object.hasOwn(envelope, "scope") || !isRecord(envelope.scope)
        || !Object.hasOwn(envelope.scope, "projectId") || !Object.hasOwn(envelope.scope, "environmentId")) return invalid();
    const scope = project(envelope.scope.projectId);
    if (scope instanceof Response) return scope;
    const { environmentId } = envelope.scope;
    if (typeof environmentId !== "string") return invalid();
    if (!scope.environmentIds.includes(environmentId)) return forbidden();

    if ((body.dataClass !== undefined && body.dataClass !== envelope.dataClass) ||
        !isWireId(wireId) ||
        (targetNodeId !== undefined && !isWireId(targetNodeId)) ||
        (estimatedCostMicroUsd !== undefined && !isMicroUsd(estimatedCostMicroUsd)) ||
        (preferredWorkerKind !== undefined && !isWorkerKind(preferredWorkerKind))) return invalid();

    return wireJson(getWireBusStore().ingestEnvelope({
      envelope: { ...envelope, scope: { tenantId: scope.tenantId, projectId: scope.projectId, environmentId } },
      tenantId: scope.tenantId, environmentIds: scope.environmentIds,
      wireId, targetNodeId, estimatedCostMicroUsd, preferredWorkerKind,
    }));
  });
}
