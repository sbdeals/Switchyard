import { choices } from "@/agent/lib/activity/feed";
import { answer, forOwner } from "@/agent/lib/core/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The people, assistants and apps that the list can be about. */
export const GET = (request: Request) => forOwner(request, async ({ email, name }) => answer(await choices([email, name])));
