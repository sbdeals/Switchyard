import { verifySessionForRequest } from "@/agent/lib/dokploy";
import { authorizationFailure } from "@/agent/lib/api-auth";
import { OTHER_PAGE_MESSAGE } from "@/agent/lib/action-call";
import { isDashboardMutation } from "@/agent/lib/request-origin";
import { duplicateError, duplicateOptions, executeEnvironmentDuplicate } from "@/agent/lib/environment-duplicate-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  if (!isDashboardMutation(request)) {
    return Response.json({ error: OTHER_PAGE_MESSAGE, code: "forbidden" }, { status: 403 });
  }
  let options;
  let fingerprint: string;
  try {
    const body = await request.json();
    options = duplicateOptions(body.options);
    if (typeof body.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(body.fingerprint)) {
      return Response.json({ error: "Look at what will be copied first." }, { status: 400 });
    }
    fingerprint = body.fingerprint;
  } catch (error) {
    return Response.json({ error: duplicateError(error) }, { status: 400 });
  }
  // Authenticate and authorize before opening a stream or starting mutations.
  try {
    const { tree } = await verifySessionForRequest(request);
    const project = tree.find((p) => p.projectId === options.projectId);
    if (!project?.environments.some((e) => e.environmentId === options.sourceEnvironmentId)) {
      return Response.json({ error: "Unknown project or environment.", code: "forbidden" }, { status: 403 });
    }
  } catch (error) {
    return authorizationFailure(error);
  }
  const encoder = new TextEncoder();
  let connected = true;
  const stream = new ReadableStream({
    async start(controller) {
      const emit = (event: unknown) => {
        if (connected) controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      };
      try {
        await executeEnvironmentDuplicate(options, fingerprint, emit);
      } catch (error) {
        emit({ type: "error", error: duplicateError(error) });
      } finally {
        if (connected) controller.close();
      }
    },
    // Complete the operation even if the tab closes; never roll back services.
    cancel() { connected = false; },
  });
  return new Response(stream, {
    headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store", "X-Accel-Buffering": "no" },
  });
}
