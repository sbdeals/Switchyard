import { runSchedule, schedules } from "@/agent/lib/assistant/schedules";
import { answer, forOwner, Refusal } from "@/agent/lib/core/route";
import { getSettings } from "@/agent/lib/core/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The owner's "Do it now". Its next time stays as it is. */
export async function POST(request: Request, { params }: RouteContext<"/api/agent/assistant/schedules/[id]/run">) {
  const { id } = await params;
  return forOwner(request, async () => {
    if (!getSettings("assistant").on) throw new Refusal("The assistant is switched off.", 409);
    await runSchedule(id);
    return answer(schedules());
  });
}
