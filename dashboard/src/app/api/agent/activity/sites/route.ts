import { sitesByDay } from "@/agent/lib/activity/sites";
import { listVisits } from "@/agent/lib/assistant/door";
import { answer, forOwner } from "@/agent/lib/core/route";
import { getSettings } from "@/agent/lib/core/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** More than are ever kept. */
const ALL_VISITS = 10_000;

/** The sites the assistant's computer asked for, per day of the time zone in `zone`. */
export const GET = (request: Request) => forOwner(request, () => answer({
  internet: getSettings("assistant").internet,
  days: sitesByDay(listVisits(ALL_VISITS), new URL(request.url).searchParams.get("zone") ?? "UTC"),
}));
