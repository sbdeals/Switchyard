import { aiInput, aiRequest, findAiNode, json, visibleAiNode, type AiContext } from "@/lib/ai-node-api";
import { aiKey, AiNodeError, readAiNodes, updateAiNodes, type AiRecord } from "@/lib/ai-node-store";
import { AiWireError, wireAiNode } from "@/lib/ai-wire";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request, { params }: AiContext) {
  return aiRequest(request, "write", async ([access]) => {
    const { id } = await params;
    const input = await aiInput(request);
    const { serviceId, includeApiKey = false, revision } = input;
    if (Object.keys(input).some((key) => !["serviceId", "includeApiKey", "revision"].includes(key)) ||
        typeof serviceId !== "string" || !serviceId || typeof includeApiKey !== "boolean" ||
        (revision !== undefined && (typeof revision !== "string" || !/^[a-zA-Z0-9_-]{43}$/.test(revision)))) {
      throw new AiNodeError("Choose a service and review the variables before applying.");
    }
    const serviceType = access.services.get(serviceId);
    if (!serviceType) throw new AiNodeError("Unknown service in this environment.", 403);
    const target = { serviceId, serviceType };
    const wire = async (records: AiRecord[]) => {
      const record = findAiNode(records, id);
      const preview = await wireAiNode(record.node, target, { includeApiKey, revision }, includeApiKey ? aiKey(record) : undefined);
      if (revision) {
        // One SWITCHYARD_AI_* destination per service. Rewiring replaces its edge.
        for (const { node } of records) {
          node.connectedServiceIds = node.connectedServiceIds.filter((value) => value !== serviceId);
        }
        record.node.connectedServiceIds.push(serviceId);
      }
      return json({ preview, node: visibleAiNode(record, access) });
    };
    try {
      return revision ? await updateAiNodes(access.scope, wire, { wiring: true }) : await wire(await readAiNodes(access.scope));
    } catch (error) {
      if (error instanceof AiWireError) return json({ error: error.message }, error.status);
      throw error;
    }
  });
}
