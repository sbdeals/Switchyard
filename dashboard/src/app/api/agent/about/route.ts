import { aboutThis, isNewer, newestVersion } from "@/agent/lib/about";
import { answer, forOwner } from "@/agent/lib/core/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (request: Request) => forOwner(request, async () => answer(await aboutThis()));

/** Looks for a newer version. A POST, because it asks somebody outside. */
export const POST = (request: Request) => forOwner(request, async () => {
  const newest = await newestVersion();
  return answer({ newest, isNewer: isNewer(newest, process.env.SWITCHYARD_VERSION ?? "") });
});
