import { recordActivity } from "@/agent/lib/core/activity";
import { answer, bodyOf, forOwner, nameOfOwner, Refusal } from "@/agent/lib/core/route";
import { sessionFromRequest } from "@/agent/lib/session";
import { newSpareCodes } from "@/agent/lib/two-step";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Ten new ones. The old ones stop working. */
export const POST = (request: Request) => forOwner(request, async (owner) => {
  const { password } = await bodyOf(request);
  if (typeof password !== "string" || !password) throw new Refusal("Type your password.");
  const spareCodes = await newSpareCodes(sessionFromRequest(request)!, password);
  recordActivity({ actor: { kind: "owner", name: nameOfOwner(owner) }, action: "sign-in.spare-codes", title: "Made new spare codes for signing in", result: "done" });
  return answer({ spareCodes });
});
