import { deleteAgent, getAgent, updateAgent } from "@/lib/call-agent/store";
import { parseAgent } from "@/lib/call-agent/validation";
import { type ItemContext, json, notFound, readJson, validId, withAccess } from "../../http";

export const runtime = "nodejs";

export function GET(request: Request, { params }: ItemContext) {
  return withAccess(request, "read", async ({ scope }) => {
    const { id } = await params;
    const agent = validId(id) && await getAgent(scope, id);
    return agent ? json({ agent }) : notFound();
  });
}

export function PUT(request: Request, { params }: ItemContext) {
  return withAccess(request, "edit", async ({ scope }) => {
    const { id } = await params;
    if (!validId(id)) return notFound();
    const input = parseAgent(await readJson(request));
    if (input.id && input.id !== id) return json({ error: "Agent IDs do not match." }, 400);
    const agent = await updateAgent(scope, id, { ...input, id });
    return agent ? json({ agent }) : notFound();
  });
}

export function DELETE(request: Request, { params }: ItemContext) {
  return withAccess(request, "edit", async ({ scope }) => {
    const { id } = await params;
    return validId(id) && await deleteAgent(scope, id) ? json({ deleted: true }) : notFound();
  });
}
