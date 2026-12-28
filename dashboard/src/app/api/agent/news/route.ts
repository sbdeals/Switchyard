import { answer, forOwner } from "@/agent/lib/core/route";
import { sendTest, whereNewsGo } from "@/agent/lib/watch/notify";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Where the owner hears of a problem, besides the page. */
export const GET = (request: Request) => forOwner(request, async () => answer(await whereNewsGo()));

/** Sends one message, so that they see it arrive. */
export const POST = (request: Request) => forOwner(request, async () => answer({ name: await sendTest() }));
