import { isBrainToken, isDoorToken } from "@/agent/lib/assistant/tokens";
import { gatewayRefusal, keyOf } from "@/agent/lib/gateway/entrance";
import { think } from "@/agent/lib/models/proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The questions of the assistant and its helpers to the brain. They come with a key for this door, never with the key of a model. */
async function handle(request: Request, { params }: { params: Promise<{ path: string[] }> }): Promise<Response> {
  const key = keyOf(request.headers);
  if (gatewayRefusal(request.headers) || !isBrainToken(key)) return Response.json({ error: { message: "This key doesn't work." } }, { status: 401 });
  return think(request, (await params).path.join("/"), isDoorToken(key));
}

export { handle as GET, handle as POST };
