import { isPrivacyTier } from "@/lib/ai-nodes/catalog";
import { getComputeRouter, isMicroUsd, isWorkerKind } from "@/lib/compute-router";
import { invalid, wireJson, wireRequest } from "@/lib/wire-api";
import { isDataClass } from "@/lib/wire-bus/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return wireRequest(request, ({ body, project }) => {
    const { projectId, dataClass, estimatedCostMicroUsd, preferredWorkerKind, privacyTier } = body;
    if (projectId !== undefined || body.environmentId !== undefined) {
      const scope = project(projectId);
      if (scope instanceof Response) return scope;
    }
    if (!isDataClass(dataClass) || !isMicroUsd(estimatedCostMicroUsd) ||
        (privacyTier !== undefined && !isPrivacyTier(privacyTier)) ||
        (preferredWorkerKind !== undefined && !isWorkerKind(preferredWorkerKind))) return invalid();

    return wireJson(getComputeRouter().previewRoute({ dataClass, estimatedCostMicroUsd, preferredWorkerKind, privacyTier }));
  });
}
