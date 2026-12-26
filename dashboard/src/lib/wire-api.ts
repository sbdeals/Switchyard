import "server-only";

import { OTHER_PAGE_MESSAGE } from "./action-call";
import { authorizationFailure } from "./api-auth";
import { verifySessionForRequest } from "./dokploy";
import { isDashboardMutation } from "./request-origin";
import { isRecord, isWireId, WireBusError } from "./wire-bus/validation";

type Body = Record<string, unknown>;
interface ProjectScope {
  projectId: string;
  tenantId: string;
  environmentIds: readonly string[];
}
interface WireRequest {
  body: Body;
  query: URLSearchParams;
  project: (id: unknown) => ProjectScope | Response;
}

export function wireJson(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

export const invalid = () => wireJson({ error: "Invalid wire request.", code: "invalid" }, 400);
export const forbidden = () => wireJson({ error: "Access denied.", code: "forbidden" }, 403);

export function isCost(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const BODY_LIMIT = 128 * 1024;
const tooLarge = () => wireJson({ error: "Request too large.", code: "too_large" }, 413);

// Count the actual bytes as well as any declared length, including chunked bodies.
async function readBody(request: Request): Promise<Body | Response> {
  if (Number(request.headers.get("content-length")) > BODY_LIMIT) return tooLarge();
  if (!request.body) return invalid();
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > BODY_LIMIT) return tooLarge();
      text += decoder.decode(value, { stream: true });
    }
    const body: unknown = JSON.parse(text + decoder.decode());
    return isRecord(body) ? body : invalid();
  } catch {
    return invalid();
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Revalidate the caller's own project.all grant before touching either singleton. */
export async function wireRequest(request: Request, run: (context: WireRequest) => Response): Promise<Response> {
  const mutation = request.method === "POST";
  if (mutation && !isDashboardMutation(request)) {
    return wireJson({ error: OTHER_PAGE_MESSAGE, code: "forbidden" }, 403);
  }

  try {
    const body = mutation ? await readBody(request) : {};
    if (body instanceof Response) return body;
    const { tree } = await verifySessionForRequest(request);
    if (mutation && !tree.some((p) => isWireId(p.projectId))) return forbidden();

    const query = new URL(request.url).searchParams;
    const selectors = query.getAll("projectId");
    if (selectors.length > 1) return invalid();
    // A project named in the URL must be authorized even for an otherwise
    // workspace-wide preview. Reject conflicting selectors before any lookup.
    if (mutation && selectors.length && body.projectId !== undefined && body.projectId !== selectors[0]) {
      return forbidden();
    }

    const project = (id: unknown): ProjectScope | Response => {
      if (!isWireId(id)) return invalid();
      const match = tree.find((p) => p.projectId === id);
      if (!match) return forbidden();
      // The Dokploy project is the tenant boundary. Never key a lookup or
      // derive a tenant HMAC from the client's claimed tenant or session email.
      return {
        projectId: match.projectId,
        tenantId: match.projectId,
        environmentIds: match.environments.map((e) => e.environmentId),
      };
    };
    return run({ body: mutation && selectors.length ? { ...body, projectId: selectors[0] } : body, query, project });
  } catch (error) {
    if (error instanceof WireBusError) {
      if (error.status === 403) return forbidden();
      return wireJson({ error: "Wire request failed.", code: error.code }, error.status);
    }
    return authorizationFailure(error);
  }
}
