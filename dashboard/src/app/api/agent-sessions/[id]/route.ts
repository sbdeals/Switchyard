import { agentApi, json, supervisor } from "@/lib/agent-runtime/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context) {
  return agentApi(request, async (principal) => {
    const { id } = await context.params;
    return json({ session: await (await supervisor(principal)).get(id) });
  });
}

export async function DELETE(request: Request, context: Context) {
  return agentApi(request, async (principal) => {
    const { id } = await context.params;
    await (await supervisor(principal)).delete(id);
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  });
}
