import { json, readBody } from "@/lib/platform/api";
import { isMachineWebhook } from "@/lib/platform/webhook";
import { receiveWebhook, WorkflowError } from "@/lib/workflows";
import type { WorkflowContext } from "../../management";

export const runtime = "nodejs";

// This endpoint has no browser session authority. Only receiveWebhook can admit
// the signed bytes, reserve their replay key and start the selected workflow.
export async function POST(request: Request, context: WorkflowContext) {
  const denied = () => json({ error: "Webhook was rejected." }, 401);
  if (!isMachineWebhook(request)) return denied();
  const { id } = await context.params;
  const url = new URL(request.url);
  const scope = url.searchParams.get("scope");
  const timestamp = request.headers.get("x-switchyard-timestamp");
  const signature = request.headers.get("x-switchyard-signature");
  if (url.pathname !== `/api/workflows/${id}/webhook` || !scope || !timestamp || !signature) return denied();

  let raw: string;
  try {
    raw = await readBody(request);
  } catch {
    return json({ error: "Invalid webhook body." }, 400);
  }
  try {
    await receiveWebhook(scope, id, raw, timestamp, signature);
    return json({ accepted: true });
  } catch (error) {
    // Identical denials for unknown, paused and unauthenticated workflows.
    if (error instanceof WorkflowError) return denied();
    return json({ error: "Webhook unavailable." }, 503);
  }
}
