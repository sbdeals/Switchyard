import { isCoder } from "@/agent/lib/assistant/coder-list";
import { codersInfo, fetchCoder, removeCoder } from "@/agent/lib/assistant/coders";
import { actAs } from "@/agent/lib/core/actor";
import { answer, bodyOf, forOwner, nameOfOwner, Refusal } from "@/agent/lib/core/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Claude Code and Codex in the assistant's computer: which ones are there, and who is signed in. */
export const GET = (request: Request) => forOwner(request, async () => answer(await codersInfo()));

/** `{ "id": "claude", "do": "get" }` fetches the newest one, `"remove"` takes it away together with its sign-in. */
export const POST = (request: Request) => forOwner(request, async (owner) => {
  const { id, do: what } = await bodyOf(request);
  if (!isCoder(id) || (what !== "get" && what !== "remove")) throw new Refusal("Say which one, and what to do with it.");
  await actAs({ kind: "owner", name: nameOfOwner(owner) }, async () => (what === "get" ? fetchCoder(id) : removeCoder(id)));
  return answer(await codersInfo());
});
