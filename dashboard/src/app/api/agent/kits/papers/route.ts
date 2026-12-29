import { MOST_ADDED } from "@/agent/lib/assistant/added";
import { answer, bytesOf, forOwner, nameOfOwner, Refusal } from "@/agent/lib/core/route";
import { incomingPapers, takePaper } from "@/agent/lib/kits/incoming";
import { readyParts } from "@/agent/lib/kits/state";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The papers that were put in lately, and how far they are. */
export const GET = (request: Request) => forOwner(request, () => answer({ papers: incomingPapers() }));

/** `?name=bill.pdf` with the file itself as the body. */
export const POST = (request: Request) => forOwner(request, async (owner) => {
  if (!readyParts().includes("papers")) throw new Refusal("The office kit isn't set up yet.", 409);
  const name = new URL(request.url).searchParams.get("name")?.split(/[\\/]/).at(-1)?.trim().slice(0, 200) || "paper.pdf";
  return answer({ paper: await takePaper(name, await bytesOf(request, MOST_ADDED), { kind: "owner", name: nameOfOwner(owner) }) }, 202);
});
