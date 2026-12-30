import { answer, bodyOf, forOwner, nameOfOwner, Refusal } from "@/agent/lib/core/route";
import { enterAddress, enterKey, forgetWay } from "@/agent/lib/models/choose";
import { isCompany } from "@/agent/lib/models/clouds";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** `{ "id": "anthropic", "key": "sk-…" }`, or `{ "id": "custom", "url": "…", "key": "…", "model": "…" }`. `models`: choose one of these and send it all again. */
export const POST = (request: Request) => forOwner(request, async (owner) => {
  const { id, key, url, model } = await bodyOf(request, 10_000);
  const by = { kind: "owner", name: nameOfOwner(owner) } as const;
  if (id === "custom") return answer(await enterAddress(by, { url, key, model }, owner) ?? {});
  if (!isCompany(id)) throw new Refusal("Choose whose key this is.");
  await enterKey(by, id, key);
  return answer({});
});

/** `{ "id": "anthropic" }`: forgets this key, or the address. */
export const DELETE = (request: Request) => forOwner(request, async (owner) => {
  const { id } = await bodyOf(request);
  if (id !== "custom" && !isCompany(id)) throw new Refusal("Choose whose key this is.");
  await forgetWay({ kind: "owner", name: nameOfOwner(owner) }, id);
  return answer({});
});
