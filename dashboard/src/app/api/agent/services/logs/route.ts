import { followLogs, type FollowedLog } from "@/agent/lib/docker";
import { requireAppAccess } from "@/agent/lib/api-auth";
import { sseFromLines } from "@/agent/lib/sse";
import { queryLogs } from "@/agent/lib/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const LINES = 300;
/** Every connection replays the tail, so replace the client's previous buffer. */
const RESET = "event: reset\ndata: {}\n\n";

// Stream an app's logs as Server-Sent Events: data: {"ts","text","part"?,"stored"?}.
export async function GET(request: Request) {
  const app = new URL(request.url).searchParams.get("app");
  if (!app) return new Response("missing ?app", { status: 400 });

  const allowed = await requireAppAccess(request, app);
  if (allowed instanceof Response) return allowed;

  // The collector persists under service.appName, the same allowlisted key.
  return sseFromLines<FollowedLog>((join) => followLogs(app, LINES, join, () => queryLogs(app, 0, LINES)), request, (line, continuation, log) => {
    const stamp = continuation ? undefined : /^\S+(?=\s)/.exec(line)?.[0];
    if (stamp && !Number.isNaN(Date.parse(stamp))) log.last = stamp;
    // Docker cuts long lines every 16 KB, and puts the same time in front of each piece.
    const text = log.last ? line.replaceAll(`${log.last} `, "") : line;
    return `data: ${JSON.stringify({ ts: log.last ? Date.parse(log.last) : Date.now(), text, part: log.part, stored: log.stored })}\n\n`;
  }, RESET, () => requireAppAccess(request, app));
}
