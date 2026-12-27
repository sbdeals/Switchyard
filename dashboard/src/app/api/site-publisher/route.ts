import { json, platformRoute, readJson } from "@/lib/platform/api";
import { getPublisher, PublisherError, runPublisher } from "@/lib/site-publisher";
import type { PublisherView } from "@/lib/site-publisher/model";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function publisherResponse(load: () => Promise<PublisherView>) {
  try {
    return json(await load());
  } catch (error) {
    if (error instanceof PublisherError) return json({ error: error.message }, error.status);
    throw error;
  }
}

export function GET(request: Request) {
  return platformRoute(request, "manage", ({ scope }) => publisherResponse(() => getPublisher(scope)));
}

export function POST(request: Request) {
  return platformRoute(request, "manage", async ({ scope }) => {
    const command = await readJson(request);
    return publisherResponse(() => runPublisher(scope, command));
  });
}
