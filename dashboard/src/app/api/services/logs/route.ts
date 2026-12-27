import { unstable_rethrow } from "next/navigation";

import { stripAnsi } from "@/lib/ansi";
import { followLogs } from "@/lib/docker";
import { requireAppAccess } from "@/lib/api-auth";
import { redactDeploymentRuntimeLines } from "@/lib/deployment-runtime-redaction";
import { sseFromLines, sseOnce } from "@/lib/sse";
import { queryLogs } from "@/lib/store";
import { redactOutput, serviceSecrets } from "../access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function privateStream(response: Response) {
  response.headers.set("Cache-Control", "private, no-store, no-transform");
  return response;
}

// Stream a container's logs as Server-Sent Events: data: {"ts","text"}.
export async function GET(request: Request) {
  const app = new URL(request.url).searchParams.get("app");
  if (!app) return new Response("missing ?app", { status: 400 });

  const allowed = await requireAppAccess(request, app);
  if (allowed instanceof Response) return allowed;

  // Every connection replays the tail, so replace the client's previous buffer.
  const reset = "event: reset\ndata: {}\n\n";
  const secrets = serviceSecrets(request, allowed, app);
  let src;
  try {
    src = await followLogs(app, 300, allowed, (values) => secrets.push(...values));
  } catch (error) {
    unstable_rethrow(error);
    return Response.json({ error: "Logs unavailable.", code: "unavailable" }, {
      status: 503, headers: { "Cache-Control": "no-store" },
    });
  }
  if (!src) {
    let history = "";
    try {
      // Older records may predate collector-side redaction.
      const lines = redactDeploymentRuntimeLines(await queryLogs(app, 0, 300), secrets);
      history = lines.map(({ ts, text }) => `data: ${JSON.stringify({ ts, text, stored: true })}\n\n`).join("");
    } catch (e) {
      unstable_rethrow(e);
      // History is optional; preserve the stopped marker if the store fails.
    }
    const line = JSON.stringify({ ts: Date.now(), text: "— container is not running —" });
    return privateStream(sseOnce(`${reset}${history}data: ${line}\n\n`));
  }

  const redact = redactOutput(secrets);
  let privateKey = false;
  return privateStream(sseFromLines(src, request, (line, continuation) => {
    const m = continuation ? null : line.match(/^(\S+)\s([\s\S]*)$/);
    const parsed = m ? Date.parse(m[1]) : NaN;
    const ts = Number.isNaN(parsed) ? Date.now() : parsed;
    const value = m && !Number.isNaN(parsed) ? m[2].replaceAll(`${m[1]} `, "") : line;
    const plain = stripAnsi(value);
    const begins = /-----BEGIN [^-\r\n]*PRIVATE KEY-----/.test(plain);
    const ends = /-----END [^-\r\n]*PRIVATE KEY-----/.test(plain);
    // sseFromLines fragments long partial lines at 64 KiB (or one UTF-16
    // code unit earlier). Fragments cannot safely be redacted in isolation.
    const hidden = privateKey || begins || ends || continuation || line.length >= 65535;
    privateKey = !ends && (privateKey || begins);
    return `data: ${JSON.stringify({ ts, text: hidden ? "[redacted]" : redact(value) })}\n\n`;
  }, reset));
}
