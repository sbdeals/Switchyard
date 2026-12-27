import { json, platformRoute } from "@/lib/platform/api";
import { previewTarget, PublisherError } from "@/lib/site-publisher";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const response = await platformRoute(request, "manage", async ({ scope }) => {
    const query = new URL(request.url).searchParams;
    const token = query.get("token");
    if (query.size !== 1 || !token || token.length > 336) {
      return json({ error: "Invalid preview link." }, 400);
    }
    try {
      // Only the currently authorized deployment and domain can supply Location.
      const location = await previewTarget(scope, token);
      return new Response(null, { status: 303, headers: { Location: location } });
    } catch (error) {
      if (error instanceof PublisherError) return json({ error: error.message }, error.status);
      throw error;
    }
  });
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}
