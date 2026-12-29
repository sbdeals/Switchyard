import { answer, bodyOf, forOwner, nameOfOwner, Refusal } from "@/agent/lib/core/route";
import { chooseLocal, disconnectLocal, removeLocal } from "@/agent/lib/models/choose";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function modelIn(request: Request) {
  const { id, engine, action } = await bodyOf(request);
  if (typeof id !== "string" || !id) throw new Refusal("Choose a model.");
  return { id, engine, action };
}

/** `{ "id": "granite4:tiny-h" }`: gets this model if it isn't here yet, and lets it answer. `job` is null when it could at once. */
export const POST = (request: Request) => forOwner(request, async (owner) =>
  answer({ job: await chooseLocal({ kind: "owner", name: nameOfOwner(owner) }, (await modelIn(request)).id) }, 202));

/** Require an explicit action and the program shown to the owner, even for older clients. */
export const DELETE = (request: Request) => forOwner(request, async (owner) => {
  const { id, engine, action } = await modelIn(request);
  const by = { kind: "owner", name: nameOfOwner(owner) } as const;
  if (typeof engine !== "string" || !engine) throw new Refusal("Choose the program running this model.");
  if (action === "disconnect") await disconnectLocal(by, id, engine);
  else if (action === "delete" || action === "discard") await removeLocal(by, id, engine, action);
  else throw new Refusal("Choose whether to disconnect, delete or discard a download.");
  return answer({});
});
