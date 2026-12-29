import { changeController, listControllers } from "@/agent/lib/computer/settings";
import { recordActivity } from "@/agent/lib/core/activity";
import { answer, bodyOf, forOwner, nameOfOwner } from "@/agent/lib/core/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (request: Request) => forOwner(request, () => answer(listControllers()));

export const POST = (request: Request) => forOwner(request, async (owner) => {
  const body = await bodyOf(request, 64_000);
  const controller = changeController(body);
  const title = body.action === "mode"
    ? `Desktop access now asks ${body.taskMode ? "once per task" : "before every action"}`
    : `${body.action === "connect" ? "Configured" : "Disconnected"} NVIDIA NOCA ${controller} access`;
  recordActivity({
    actor: { kind: "owner", name: nameOfOwner(owner) },
    action: "computer.access", title, result: "done",
  });
  return answer(listControllers());
});
