import { aiInput, aiRequest, findAiNode, json, visibleAiNode, type AiContext } from "@/lib/ai-node-api";
import { editAiNode, readAiNodes, updateAiNodes } from "@/lib/ai-node-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request, { params }: AiContext) {
  return aiRequest(request, "read", async ([access]) => {
    const record = findAiNode(await readAiNodes(access.scope), (await params).id);
    return json({ node: visibleAiNode(record, access) });
  });
}

export function PATCH(request: Request, { params }: AiContext) {
  return aiRequest(request, "write", async ([access]) => {
    const { id } = await params;
    const input = await aiInput(request);
    const updated = await updateAiNodes(access.scope, (records) => {
      const current = findAiNode(records, id);
      const record = editAiNode(access.scope, input, current);
      records[records.indexOf(current)] = record;
      return record;
    });
    return json({ node: visibleAiNode(updated, access) });
  });
}

export function DELETE(request: Request, { params }: AiContext) {
  return aiRequest(request, "write", async ([{ scope }]) => {
    const { id } = await params;
    await updateAiNodes(scope, (records) => {
      const record = findAiNode(records, id);
      records.splice(records.indexOf(record), 1);
    });
    return json({ deleted: true });
  });
}
