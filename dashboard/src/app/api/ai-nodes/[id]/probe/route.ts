import { aiRequest, findAiNode, json, type AiContext } from "@/lib/ai-node-api";
import { aiKey, AiNodeError, readAiNodes, updateAiNodes } from "@/lib/ai-node-store";
import { probeAiNode } from "@/lib/ai-probe";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request, { params }: AiContext) {
  return aiRequest(request, "write", async ([{ scope }]) => {
    const { id } = await params;
    const snapshot = findAiNode(await readAiNodes(scope), id);
    // A slow check must not block edits, restore deleted nodes or overwrite a new connection.
    const result = await probeAiNode(snapshot.node, aiKey(snapshot));
    const latest = await updateAiNodes(scope, (records) => {
      const current = findAiNode(records, id);
      if (current.sealedKey !== snapshot.sealedKey || current.node.endpointUrl !== snapshot.node.endpointUrl ||
          current.node.defaultModel !== snapshot.node.defaultModel || current.node.providerType !== snapshot.node.providerType) {
        throw new AiNodeError("The connection changed. Test it again.", 409);
      }
      // Another check may have finished while this one was in flight.
      // Do not overwrite it with an older observation.
      if (current.node.lastProbe && current.node.lastProbe.checkedAt !== snapshot.node.lastProbe?.checkedAt) {
        return current.node.lastProbe;
      }
      current.node.lastProbe = result;
      return result;
    });
    return json(latest);
  });
}
