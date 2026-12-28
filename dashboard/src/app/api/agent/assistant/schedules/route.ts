import { schedules } from "@/agent/lib/assistant/schedules";
import { answer, forOwner } from "@/agent/lib/core/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (request: Request) => forOwner(request, () => answer(schedules()));
