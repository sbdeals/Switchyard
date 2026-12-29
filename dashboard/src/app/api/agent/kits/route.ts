import { answer, forOwner } from "@/agent/lib/core/route";
import { kitsView } from "@/agent/lib/kits/view";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (request: Request) => forOwner(request, async () => answer(await kitsView()));
