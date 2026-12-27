import { json } from "@/lib/platform/api";
import { runWorkflow } from "@/lib/workflows";
import { manageWorkflow, readOptions, type WorkflowContext } from "../../management";

export const runtime = "nodejs";

export async function POST(request: Request, context: WorkflowContext) {
  return manageWorkflow(request, context, async (scope, id) => {
    const { payload, dryRun } = await readOptions(request, ["payload", "dryRun"]);
    // Never turn an omitted or misspelled simulation flag into a live run.
    if (typeof dryRun !== "boolean") return json({ error: "Choose a dry run or a live run." }, 400);
    return json(await runWorkflow(scope, id, payload, dryRun));
  });
}
