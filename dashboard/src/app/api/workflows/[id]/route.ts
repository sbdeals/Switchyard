import { json, readJson } from "@/lib/platform/api";
import { deleteWorkflow, getWorkflow, saveWorkflow } from "@/lib/workflows";
import { manageWorkflow, type WorkflowContext } from "../management";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, context: WorkflowContext) {
  return manageWorkflow(request, context, async (scope, id) => json(await getWorkflow(scope, id)));
}

export async function PUT(request: Request, context: WorkflowContext) {
  return manageWorkflow(request, context, async (scope, id) => json(await saveWorkflow(scope, await readJson(request), id)));
}

export async function DELETE(request: Request, context: WorkflowContext) {
  return manageWorkflow(request, context, async (scope, id) => {
    await deleteWorkflow(scope, id);
    return json({ deleted: true });
  });
}
