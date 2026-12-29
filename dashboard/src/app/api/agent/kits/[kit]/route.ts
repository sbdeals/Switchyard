import { answer, bodyOf, forOwner, nameOfOwner, Refusal } from "@/agent/lib/core/route";
import type { Actor } from "@/agent/lib/core/types";
import type { Account } from "@/agent/lib/dokploy";
import { isKit, isPart, PARTS } from "@/agent/lib/kits/catalogue";
import { installKit } from "@/agent/lib/kits/install";
import { removeParts } from "@/agent/lib/kits/remove";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ kit: string }> };
const by = (owner: Account): Actor => ({ kind: "owner", name: nameOfOwner(owner) });

async function wanted({ params }: Context, parts: unknown) {
  const { kit } = await params;
  if (!isKit(kit)) throw new Refusal("There is no such kit.", 404);
  const chosen = Array.isArray(parts) ? parts.filter(isPart).filter((part) => PARTS[part].kit === kit) : [];
  if (!chosen.length) throw new Refusal("Choose at least one of them.");
  return { kit, parts: chosen };
}

/** `{ "parts": ["films"], "language": "en-US", "timeZone": "Europe/Amsterdam" }` sets them up, or goes on where it stopped. */
export const POST = (request: Request, context: Context) => forOwner(request, async (owner) => {
  const { parts, language, timeZone } = await bodyOf(request);
  const { kit, parts: chosen } = await wanted(context, parts);
  return answer({ job: await installKit(kit, { parts: chosen, language, timeZone }, by(owner)) }, 202);
});

/** `{ "parts": ["films"], "data": false }` takes them off, with what is in them or without. */
export const DELETE = (request: Request, context: Context) => forOwner(request, async (owner) => {
  const { parts, data } = await bodyOf(request);
  if (typeof data !== "boolean") throw new Refusal("Say whether what is in it goes too.");
  return answer({ job: removeParts((await wanted(context, parts)).parts, { data }, by(owner)) }, 202);
});
