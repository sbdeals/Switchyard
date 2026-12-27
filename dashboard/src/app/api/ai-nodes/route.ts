import { aiInput, aiRequest, json, visibleAiNode } from "@/lib/ai-node-api";
import { editAiNode, readAiNodes, updateAiNodes } from "@/lib/ai-node-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return aiRequest(request, "list", async (scopes, canEdit) => {
    const groups = await Promise.all(scopes.map(async (access) => {
      const records = await readAiNodes(access.scope);
      return records.map((record) => visibleAiNode(record, access));
    }));
    return json({ nodes: groups.flat(), canEdit });
  });
}

export function POST(request: Request) {
  return aiRequest(request, "write", async ([{ scope }]) => {
    const input = await aiInput(request);
    const record = editAiNode(scope, input);
    await updateAiNodes(scope, (records) => records.push(record));
    return json({ node: record.node }, 201);
  });
}
