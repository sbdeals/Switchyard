import { answer, bodyOf, forOwner, nameOfOwner, Refusal } from "@/agent/lib/core/route";
import { connectPart, disconnectPart, isTheirs } from "@/agent/lib/kits/connect";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const wanted = (part: unknown) => {
  if (!isTheirs(part)) throw new Refusal("Only Home Assistant and Jellyfin can be connected.");
  return part;
};

/** `{ "part": "lights", "address": "http://192.168.1.50:8123", "key": "…" }` */
export const POST = (request: Request) => forOwner(request, async (owner) => {
  const { part, address, key } = await bodyOf(request);
  if (typeof address !== "string" || typeof key !== "string") throw new Refusal("The address and the key are both needed.");
  return answer({ job: await connectPart(wanted(part), { address, key }, { kind: "owner", name: nameOfOwner(owner) }) }, 202);
});

/** `{ "part": "lights" }` */
export const DELETE = (request: Request) => forOwner(request, async (owner) => {
  await disconnectPart(wanted((await bodyOf(request)).part), { kind: "owner", name: nameOfOwner(owner) });
  return answer({ ok: true });
});
