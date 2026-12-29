import { Refusal } from "@/agent/lib/core/route";
import { gatewayRefusal, isUploadPath } from "@/agent/lib/gateway/entrance";
import { receiveFolder } from "@/agent/lib/gateway/tools/folder";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" };

/**
 * The code of an app, packed with tar, from a folder where another assistant
 * works. Every line shows up in its terminal as it comes; the last one says
 * how it ended.
 */
export async function PUT(request: Request, { params }: RouteContext<"/api/agent/mcp/upload/[token]">): Promise<Response> {
  const refusal = gatewayRefusal(request.headers, false);
  if (refusal) return new Response(refusal.error, { status: refusal.status, headers });
  const { token } = await params;
  if (!isUploadPath(`/api/agent/mcp/upload/${token}`)) return new Response("Invalid upload address.", { status: 404, headers });
  let arrived: Awaited<ReturnType<typeof receiveFolder>>;
  try {
    // next.config.ts limits how long this can be.
    arrived = await receiveFolder(token, async () => Buffer.from(await request.arrayBuffer()));
  } catch (error) {
    if (error instanceof Refusal) return new Response(`NOT DONE. ${error.message}\n`, { status: error.status, headers });
    console.error("[upload]", error instanceof Error ? error.message : error);
    return new Response("NOT DONE. Switchyard made a mistake. Send it once more.\n", { status: 500, headers });
  }
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    async start(controller) {
      let last = "";
      const say = (line: string) => {
        if (line === last) return;
        last = line;
        try { controller.enqueue(encoder.encode(`${line}\n`)); } catch { /* nobody reads any more; the work goes on */ }
      };
      say(`${arrived.files === 1 ? "1 file" : `${arrived.files} files`} arrived.`);
      say((await arrived.putOnline(say)).text);
      try { controller.close(); } catch { /* already closed */ }
    },
  }), { headers });
}
