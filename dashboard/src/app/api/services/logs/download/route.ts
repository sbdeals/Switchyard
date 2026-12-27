import { unstable_rethrow } from "next/navigation";

import { readRecentLogs } from "@/lib/docker";
import { requireAppAccess } from "@/lib/api-auth";
import { stripAnsi } from "@/lib/ansi";
import { redactDeploymentRuntimeLines } from "@/lib/deployment-runtime-redaction";
import { capLogLines, logDownloadFilename, logDownloadStream } from "@/lib/log-export";
import { serviceSecrets } from "../../access";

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
    const secrets = serviceSecrets(request, allowed, app);
    const raw = (await readRecentLogs(app, limit, allowed, (values) => secrets.push(...values))).slice(-limit);
    const lines = redactDeploymentRuntimeLines(raw, secrets);
    // JSON exports preserve the original numeric SGR color sequences when
    // they contain only styling and the visible text required no masking.
    if (format === "json") {
      for (const [index, line] of lines.entries()) {
        const original = raw[index].text;
        if (original.includes("\x1b") && original.replace(/\x1b\[[\d;]*m/g, "") === stripAnsi(line.text)) {
          line.text = original;
        }
      }
    }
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
