import { askAgain } from "@/agent/lib/core/ask-again";
import { subscribe } from "@/agent/lib/core/live";
import { ownerOrRefusal } from "@/agent/lib/core/owner";
import { SSE_HEADERS } from "@/agent/lib/sse";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HEARTBEAT_MS = 20_000;

/**
 * Everything that happens, as it happens (core/types.ts#LiveEvent). While Dokploy doesn't answer, whoever was an owner
 * before only hears how far a job is: they may be putting back what makes Dokploy well again.
 */
export async function GET(request: Request) {
  const ask = () => ownerOrRefusal(request, { lastKnown: true });
  const owner = await ask();
  if (owner instanceof Response) return owner;
  const encoder = new TextEncoder();
  let stop = () => {};
  const stream = new ReadableStream({
    start(controller) {
      const send = (text: string) => controller.enqueue(encoder.encode(text));
      const unsubscribe = subscribe((event) => { if (!owner.lastKnown || event.type === "job") send(`data: ${JSON.stringify(event)}\n\n`); });
      const heartbeat = setInterval(() => send("event: alive\ndata: 1\n\n"), HEARTBEAT_MS);
      const close = () => {
        stop();
        try { controller.close(); } catch { /* already closed */ }
      };
      const settle = askAgain(async () => {
        const now = await ask();
        // The browser connects anew at once, and then it is the owner or not.
        return owner.lastKnown && !(now instanceof Response) && !now.lastKnown ? new Response(null, { status: 401 }) : now;
      }, close);
      stop = () => {
        settle();
        unsubscribe();
        clearInterval(heartbeat);
        request.signal.removeEventListener("abort", close);
      };
      request.signal.addEventListener("abort", close, { once: true });
      // The first bytes connect the page. Its browser calls that "open": an event of ours by that name would come on top.
      send(": connected\n\n");
      // It may have left while its sign-in was looked at. Nobody says that a second time.
      if (request.signal.aborted) close();
    },
    cancel: () => stop(),
  });
  return new Response(stream, { headers: { ...SSE_HEADERS, "X-Accel-Buffering": "no" } });
}
