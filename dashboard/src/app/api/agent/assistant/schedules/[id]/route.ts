import { removeSchedule, schedules, switchSchedule } from "@/agent/lib/assistant/schedules";
import { answer, bodyOf, forOwner, Refusal } from "@/agent/lib/core/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** `{ "on": false }` */
export async function PATCH(request: Request, { params }: RouteContext<"/api/agent/assistant/schedules/[id]">) {
  const { id } = await params;
  return forOwner(request, async () => {
    const { on } = await bodyOf(request);
    if (typeof on !== "boolean") throw new Refusal("Say whether it should be on.");
    switchSchedule(id, on);
    return answer(schedules());
  });
}

export async function DELETE(request: Request, { params }: RouteContext<"/api/agent/assistant/schedules/[id]">) {
  const { id } = await params;
  return forOwner(request, () => {
    removeSchedule(id);
    return answer(schedules());
  });
}
