import { deleteCall, getCall, updateDisposition } from "@/lib/call-agent/store";
import { parseDisposition } from "@/lib/call-agent/validation";
import { type ItemContext, json, notFound, readJson, validId, withAccess } from "../../http";

export const runtime = "nodejs";

export function GET(request: Request, { params }: ItemContext) {
  return withAccess(request, "read", async ({ scope }) => {
    const { id } = await params;
    const call = validId(id) && await getCall(scope, id);
    return call ? json({ call }) : notFound();
  });
}

export function PATCH(request: Request, { params }: ItemContext) {
  return withAccess(request, "edit", async ({ scope }) => {
    const { id } = await params;
    if (!validId(id)) return notFound();
    const input = await readJson(request);
    const disposition = parseDisposition(input && typeof input === "object" &&
      "disposition" in input ? input.disposition : undefined);
    const call = await updateDisposition(scope, id, disposition);
    return call ? json({ call }) : notFound();
  });
}

export function DELETE(request: Request, { params }: ItemContext) {
  return withAccess(request, "edit", async ({ scope }) => {
    const { id } = await params;
    return validId(id) && await deleteCall(scope, id) ? json({ deleted: true }) : notFound();
  });
}
