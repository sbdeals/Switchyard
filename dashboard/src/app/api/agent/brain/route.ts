import { answer, bodyOf, forOwner, nameOfOwner, Refusal } from "@/agent/lib/core/route";
import { setLimit, setModelOptions, setPrivate, chooseOutside, choosePeer } from "@/agent/lib/models/choose";
import { brainInfo } from "@/agent/lib/models/info";
import { wakeAgain } from "@/agent/lib/models/local";
import { isOutside } from "@/agent/lib/models/offered";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** What answers, who else could, and what it cost. */
export const GET = (request: Request) => forOwner(request, async () => answer(await brainInfo()));

/** `{ "private": true }`, `{ "monthlyLimit": 20 }`, `{ "wake": true }`, or `{ "use": { "id": "anthropic", "model": "…" } }`: somebody outside answers from now on. */
export const PATCH = (request: Request) => forOwner(request, async (owner) => {
  const wanted = await bodyOf(request);
  const by = { kind: "owner", name: nameOfOwner(owner) } as const;
  if ("selfHostedPeer" in wanted) {
    if (typeof wanted.selfHostedPeer !== "string" || Object.keys(wanted).length !== 1) throw new Refusal("Choose one paired model.");
    await setPrivate(by, true, wanted.selfHostedPeer);
    return answer({});
  }
  if ("peer" in wanted) {
    if (Object.keys(wanted).length !== 1) throw new Refusal("Choose the paired computer separately from other settings.");
    await choosePeer(by, wanted.peer);
    return answer({});
  }
  if ("options" in wanted) await setModelOptions(by, wanted.options);
  if (typeof wanted.private === "boolean") await setPrivate(by, wanted.private);
  if ("monthlyLimit" in wanted) await setLimit(by, wanted.monthlyLimit);
  if (wanted.wake === true) void wakeAgain();
  if (wanted.use) {
    const { id, model = null } = wanted.use as { id?: unknown; model?: unknown };
    if (!isOutside(id) || (model !== null && typeof model !== "string")) throw new Refusal("Choose who should answer.");
    await chooseOutside(by, id, model);
  }
  return answer({});
});
