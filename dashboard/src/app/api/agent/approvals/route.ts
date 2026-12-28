import { listApprovals } from "@/agent/lib/core/approvals";
import { answer, forOwner } from "@/agent/lib/core/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** What waits for the owner, or with ?status=all also what was answered. */
export const GET = (request: Request) => forOwner(request, () =>
  answer({ approvals: new URL(request.url).searchParams.get("status") === "all" ? listApprovals() : listApprovals("waiting") }));
