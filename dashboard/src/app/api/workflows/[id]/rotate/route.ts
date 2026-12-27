import { json } from "@/lib/platform/api";
import { rotateWebhook } from "@/lib/workflows";
import { manageWorkflow, readOptions, type WorkflowContext } from "../../management";

export const runtime = "nodejs";

export async function POST(request: Request, context: WorkflowContext) {
  return manageWorkflow(request, context, async (scope, id) => {
    const { webhookSecret } = await readOptions(request, ["webhookSecret"]);
    if (webhookSecret !== undefined && typeof webhookSecret !== "string") {
      return json({ error: "Check the signing key." }, 400);
    }
    return json(await rotateWebhook(scope, id, webhookSecret));
  });
}
