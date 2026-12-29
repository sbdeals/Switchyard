import { answer, bodyOf, forOwner, nameOfOwner, Refusal } from "@/agent/lib/core/route";
import { accountsOf } from "@/agent/lib/kits/accounts";
import { isPart } from "@/agent/lib/kits/catalogue";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** `{ "part": "films" }`: who can sign in there, with the passwords. A POST, because it is written down. */
export const POST = (request: Request) => forOwner(request, async (owner) => {
  const { part } = await bodyOf(request);
  if (!isPart(part)) throw new Refusal("There is no such app in the kits.", 404);
  return answer({ accounts: accountsOf(part, { kind: "owner", name: nameOfOwner(owner) }) });
});
