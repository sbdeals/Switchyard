import { answer, forOwner } from "@/agent/lib/core/route";
import { getYard } from "@/agent/lib/watch/yard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (request: Request) => forOwner(request, async () => answer(await getYard()));
