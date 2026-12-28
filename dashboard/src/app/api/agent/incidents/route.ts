import { answer, forOwner } from "@/agent/lib/core/route";
import { listIncidents } from "@/agent/lib/watch/incidents";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** What is wrong now. `?all=1`: what was wrong before as well. */
export const GET = (request: Request) =>
  forOwner(request, () => answer({ incidents: listIncidents({ open: new URL(request.url).searchParams.get("all") !== "1" }) }));
