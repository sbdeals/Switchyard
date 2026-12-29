import { actAs } from "@/agent/lib/core/actor";
import { answer, forOwner, nameOfOwner } from "@/agent/lib/core/route";
import { testCopy } from "@/agent/lib/backup/work";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = (request: Request, { params }: { params: Promise<{ id: string }> }) => forOwner(request, async (owner) => {
  const { id } = await params;
  return answer({ job: actAs({ kind: "owner", name: nameOfOwner(owner) }, () => testCopy(id)) }, 202);
});
