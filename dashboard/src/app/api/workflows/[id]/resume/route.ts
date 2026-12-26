import { json } from "@/lib/platform/api";
import { setPaused } from "@/lib/workflows";
import { manageWorkflow, type WorkflowContext } from "../../management";

export const runtime = "nodejs";

export async function POST(request: Request, context: WorkflowContext) {
  return manageWorkflow(request, context, async (scope, id) => json(await setPaused(scope, id, false)));
}
