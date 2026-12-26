import { OTHER_PAGE_MESSAGE } from "@/lib/action-call";
import { authorizationFailure, requireAppAccess } from "@/lib/api-auth";
import { serverSecrets } from "@/lib/context-graph/redact";
import { redactDeploymentLog } from "@/lib/deployment-log-redaction";
import { knownAppSecrets, roleForSession, verifySessionForRequest, withVerifiedSession } from "@/lib/dokploy";
import { createErrorRedactor } from "@/lib/error-redaction";
import { json, readJson } from "@/lib/platform/api";
import { isDashboardMutation } from "@/lib/request-origin";
import { requestSessionToken } from "@/lib/session-cookie";
import { canEditWorkspace } from "@/lib/workspace-access";

async function mutationBody(request: Request): Promise<Record<string, unknown> | Response> {
  if (!isDashboardMutation(request, { requireMatchingOrigin: true })) {
    return json({ error: OTHER_PAGE_MESSAGE, code: "forbidden" }, 403);
  }
  let input: unknown;
  try {
    input = await readJson(request);
  } catch {
    return json({ error: "Expected a JSON object up to 128 KiB." }, 400);
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return json({ error: "Expected a JSON object." }, 400);
  }
  return input as Record<string, unknown>;
}

/** For Dokploy operations addressed by ID, including remote applications.
 * The handler must resolve that ID in principal.tree before any service RPC.
 * Never let the framework's cookie store switch users between check and write. */
export async function serviceMutation(
  request: Request,
  handle: (body: Record<string, unknown>, principal: Awaited<ReturnType<typeof verifySessionForRequest>>) => Promise<Response>,
): Promise<Response> {
  const body = await mutationBody(request);
  if (body instanceof Response) return body;
  try {
    const principal = await verifySessionForRequest(request);
    if (!canEditWorkspace(await roleForSession(principal))) {
      return json({ error: "Access denied.", code: "forbidden" }, 403);
    }
    return await withVerifiedSession(principal, () => handle(body, principal));
  } catch (error) {
    return authorizationFailure(error);
  }
}

// Both endpoints execute commands with the container's privileges, including
// psql's ostensibly read-only operations. Visibility alone cannot grant that.
export async function serviceCommand(request: Request) {
  const body = await mutationBody(request);
  if (body instanceof Response) return body;
  const app = body.app;
  if (typeof app !== "string" || !app) return json({ error: "Missing service name." }, 400);
  const allowed = await requireAppAccess(request, app, { requireEditor: true });
  if (allowed instanceof Response) return allowed;
  return { body, app, allowed };
}

// Keep credentials associated with the current request, never with a response.
export function serviceSecrets(request: Request, allowed: Set<string>, app: string) {
  const secrets = [...knownAppSecrets(allowed, app), ...serverSecrets()];
  const token = requestSessionToken(request.headers);
  if (token) secrets.push(token);
  return secrets;
}

export function redactOutput(secrets: string[]) {
  const redact = createErrorRedactor(secrets, "");
  return (text: string) => redactDeploymentLog(text, redact);
}
