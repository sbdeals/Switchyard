import { recordActivity } from "@/agent/lib/core/activity";
import { answer, bodyOf, forOwner, nameOfOwner } from "@/agent/lib/core/route";
import { sessionFromRequest } from "@/agent/lib/session";
import { signOutOthers } from "@/agent/lib/two-step";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Every other browser and phone is out, and none is trusted any more. A window that came in with a key says first whose it is. */
export const DELETE = (request: Request) => forOwner(request, async (owner) => {
  const from = sessionFromRequest(request)!;
  const { password, code } = from.dokployCookie ? {} : await bodyOf(request);
  await signOutOthers(from, String(password ?? ""), String(code ?? ""));
  recordActivity({ actor: { kind: "owner", name: nameOfOwner(owner) }, action: "sign-in.others", title: "Signed out every other browser and phone", result: "done" });
  return answer({});
});
