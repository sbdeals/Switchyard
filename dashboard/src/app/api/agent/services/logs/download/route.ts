import { unstable_rethrow } from "next/navigation";

import { readRecentLogs } from "@/agent/lib/docker";
import { requireAppAccess } from "@/agent/lib/api-auth";
import { capLogLines, logDownloadFilename, logDownloadStream } from "@/agent/lib/log-export";
import { queryLogs } from "@/agent/lib/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const app = params.get("app");
  if (!app) return new Response("missing ?app", { status: 400 });

  const allowed = await requireAppAccess(request, app);
  if (allowed instanceof Response) return allowed;

  const format = params.get("format") ?? "log";
  if (format !== "log" && format !== "json") return new Response("unknown format", { status: 400 });
  const limit = capLogLines(params.get("lines"));
  try {
    const written = await readRecentLogs(app, limit, allowed);
    // Like the page: once the app itself is gone, there is still what was kept.
    const lines = written.length ? written.slice(-limit) : await queryLogs(app, 0, limit);
    return new Response(logDownloadStream(lines, format), {
      headers: {
        "Content-Type": format === "json" ? "application/json; charset=utf-8" : "text/plain; charset=utf-8",
        "Content-Disposition": `attachment; filename="${logDownloadFilename(app, format)}"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (e) {
    unstable_rethrow(e);
    return Response.json({ error: "Logs unavailable.", code: "unavailable" }, { status: 503 });
  }
}
