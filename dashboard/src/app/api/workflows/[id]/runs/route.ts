import { json } from "@/lib/platform/api";
import { runHistory } from "@/lib/workflows";
import { manageWorkflow, type WorkflowContext } from "../../management";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, context: WorkflowContext) {
  return manageWorkflow(request, context, async (scope, id) => json(await runHistory(scope, id)));
}
