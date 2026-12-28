import { listJobs } from "@/agent/lib/core/jobs";
import { answer, forOwner } from "@/agent/lib/core/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Also while Dokploy doesn't answer: something may be put back that makes it well again. */
export const GET = (request: Request) => forOwner(request, () => answer({ jobs: listJobs() }), { lastKnown: true });
