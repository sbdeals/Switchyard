import { stopJob } from "@/agent/lib/core/jobs";
import { answer, forOwner, Refusal } from "@/agent/lib/core/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Stop it. */
export const DELETE = (request: Request, { params }: { params: Promise<{ id: string }> }) => forOwner(request, async () => {
  const job = stopJob((await params).id);
  if (!job) throw new Refusal("This has already ended.", 404);
  return answer({ job });
});
