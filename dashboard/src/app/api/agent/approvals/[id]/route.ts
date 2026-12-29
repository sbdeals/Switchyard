import { answer, bodyOf, forOwner, nameOfOwner, Refusal } from "@/agent/lib/core/route";
import { answerApproval } from "@/agent/lib/gateway/run";
import "@/agent/lib/gateway/tools";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The owner's yes or no. What they type into the card is used once and never saved here. */
export const POST = (request: Request, { params }: RouteContext<"/api/agent/approvals/[id]">) => forOwner(request, async (owner) => {
  const { answer: decision, fields } = await bodyOf(request);
  if (decision !== "approved" && decision !== "refused") throw new Refusal("Say yes or no.");
  const typed = Object.entries(fields && typeof fields === "object" ? fields : {}).filter((entry): entry is [string, string] => typeof entry[1] === "string");
  return answer({ approval: answerApproval((await params).id, decision, nameOfOwner(owner), Object.fromEntries(typed)) });
});
