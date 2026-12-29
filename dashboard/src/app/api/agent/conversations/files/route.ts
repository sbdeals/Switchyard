import { addFile, MOST_ADDED } from "@/agent/lib/assistant/added";
import { answer, bytesOf, forOwner } from "@/agent/lib/core/route";
import { isPaper } from "@/agent/lib/kits/papers";
import { readyParts } from "@/agent/lib/kits/state";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * `?name=bill.pdf` with the file itself as the body. The answer has the name to
 * write into the message, and whether there is a place for papers.
 */
export const POST = (request: Request) => forOwner(request, async () => {
  const added = await addFile(new URL(request.url).searchParams.get("name") ?? "", await bytesOf(request, MOST_ADDED));
  return answer({ ...added, papers: readyParts().includes("papers") && isPaper(added.name) }, 201);
});
