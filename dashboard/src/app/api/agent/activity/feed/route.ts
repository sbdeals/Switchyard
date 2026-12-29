import { feed } from "@/agent/lib/activity/feed";
import { filterFrom } from "@/agent/lib/activity/filters";
import { answer, forOwner } from "@/agent/lib/core/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** One page of what was done, newest first. `before` is the id of the last entry of the page before. */
export const GET = (request: Request) => forOwner(request, ({ email, name }) => {
  const params = new URL(request.url).searchParams;
  const limit = Math.min(Math.max(1, Number(params.get("limit")) || 50), 199);
  return answer(feed(filterFrom(params), [email, name], { before: params.get("before") ?? undefined, limit }));
});
