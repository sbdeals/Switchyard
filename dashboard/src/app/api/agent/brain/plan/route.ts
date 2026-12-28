import { answer, forOwner, nameOfOwner } from "@/agent/lib/core/route";
import { forgetWay, signInToPlan } from "@/agent/lib/models/choose";
import { cancelSignIn, signIn } from "@/agent/lib/models/plan";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Gets a code that the owner types in at OpenAI. */
export const POST = (request: Request) => forOwner(request, async (owner) => answer(await signInToPlan({ kind: "owner", name: nameOfOwner(owner) })));

/** Gives the code up if one is waiting, or signs out. */
export const DELETE = (request: Request) => forOwner(request, async (owner) => {
  if (signIn().state === "waiting") cancelSignIn(); else await forgetWay({ kind: "owner", name: nameOfOwner(owner) }, "chatgpt");
  return answer(signIn());
});
