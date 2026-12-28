import { answer, forOwner } from "@/agent/lib/core/route";
import { planMove } from "@/agent/lib/walls/move";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** What it would mean to put a wall around this project, or with `?walled=false` to take it down. Changes nothing. */
export const GET = (request: Request, { params }: { params: Promise<{ id: string }> }) => forOwner(request, async () =>
  answer(await planMove((await params).id, new URL(request.url).searchParams.get("walled") !== "false")));
