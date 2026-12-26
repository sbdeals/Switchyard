import { roleForSession, verifySessionForRequest, withVerifiedSession } from "@/lib/dokploy";
import { authorizationFailure } from "@/lib/api-auth";
import { OTHER_PAGE_MESSAGE } from "@/lib/action-call";
import { isDashboardMutation } from "@/lib/request-origin";
import { duplicateError, duplicateOptions, executeEnvironmentDuplicate, previewSelection } from "@/lib/environment-duplicate-server";
import { canEditWorkspace } from "@/lib/workspace-access";
import { readJson } from "@/lib/platform/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  if (!isDashboardMutation(request)) {
    return Response.json({ error: OTHER_PAGE_MESSAGE, code: "forbidden" }, { status: 403 });
  }
  let options: ReturnType<typeof duplicateOptions>;
  let fingerprint: string;
  try {
    const body = await readJson(request);
    if (!body || typeof body !== "object" || !("options" in body) || !("fingerprint" in body)) {
      return Response.json({ error: "Review a preflight before duplicating." }, { status: 400 });
    }
    options = duplicateOptions(body.options);
    if (typeof body.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(body.fingerprint)) {
      return Response.json({ error: "Review a preflight before duplicating." }, { status: 400 });
    }
    fingerprint = body.fingerprint;
  } catch (error) {
    return Response.json({ error: duplicateError(error) }, { status: 400 });
  }
  // Authenticate and authorize before opening a stream or starting mutations.
  let principal: Awaited<ReturnType<typeof verifySessionForRequest>>;
  let organizationId: string | undefined;
  try {
    principal = await verifySessionForRequest(request);
    const project = principal.tree.find((p) => p.projectId === options.projectId);
    const source = project?.environments.find((e) => e.environmentId === options.sourceEnvironmentId);
    if (!project || !source || (source.projectId !== undefined && source.projectId !== project.projectId)) {
      return Response.json({ error: "Unknown project or environment.", code: "forbidden" }, { status: 403 });
    }
    if (options.preview && (!isDashboardMutation(request, { requireMatchingOrigin: true }) ||
        !previewSelection(source, options.preview.serviceIds) || !canEditWorkspace(await roleForSession(principal)))) {
      return Response.json({ error: "Cannot fork this selection.", code: "forbidden" }, { status: 403 });
    }
    organizationId = project.organizationId;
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
        await withVerifiedSession(principal, () => executeEnvironmentDuplicate(options, fingerprint, emit, { organizationId }));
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
