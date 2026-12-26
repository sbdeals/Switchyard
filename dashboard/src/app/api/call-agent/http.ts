import "server-only";
import { OTHER_PAGE_MESSAGE } from "@/lib/action-call";
import { authorizationFailure } from "@/lib/api-auth";
import { callAgentAccess, type CallAgentAccess } from "@/lib/call-agent/access";
import { StoreFullError } from "@/lib/call-agent/store";
import { ValidationError } from "@/lib/call-agent/validation";
import { isDashboardMutation } from "@/lib/request-origin";

export type ItemContext = { params: Promise<{ id: string }> };

export function json(value: unknown, status = 200) {
  return Response.json(value, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export function notFound() {
  return json({ error: "Record not found." }, 404);
}

export function validId(id: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
}

class RequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Enforce the limit even for a chunked or misleadingly sized request.
 * Preserve a leading BOM in the authenticated raw payload and reject malformed UTF-8. */
export async function readBody(request: Request, maxBytes: number): Promise<string> {
  const tooLarge = new RequestError(413, "Request too large.");
  if (Number(request.headers.get("content-length")) > maxBytes) throw tooLarge;
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError(400, "Missing request body.");
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        void reader.cancel().catch(() => {});
        throw tooLarge;
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, "Invalid request body.");
  } finally {
    reader.releaseLock();
  }
}

export async function readJson(request: Request): Promise<unknown> {
  const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type !== "application/json") throw new RequestError(415, "Send JSON.");
  const raw = await readBody(request, 160 * 1024);
  try {
    return JSON.parse(raw);
  } catch {
    throw new RequestError(400, "Invalid JSON.");
  }
}

export function requestFailure(error: unknown): Response {
  if (error instanceof RequestError) return json({ error: error.message }, error.status);
  if (error instanceof ValidationError) return json({ error: error.message }, 400);
  if (error instanceof StoreFullError) return json({ error: "Studio storage limit reached." }, 409);
  // Never forward a parser excerpt, a filesystem path or an upstream error.
  return authorizationFailure(error);
}

/** All dashboard routes recheck the current membership, even during polling. */
export async function withAccess(
  request: Request,
  permission: "read" | "edit",
  run: (access: CallAgentAccess) => Promise<Response>,
) {
  const read = request.method === "GET" || request.method === "HEAD";
  // Browsers normally omit Origin on same-origin reads. Reject contradictory
  // browser evidence on reads too, before asking Dokploy about the session.
  const site = request.headers.get("sec-fetch-site");
  if ((site !== null && site !== "same-origin" && site !== "none") ||
      ((!read || request.headers.has("origin")) && !isDashboardMutation(request))) {
    return json({ error: OTHER_PAGE_MESSAGE, code: "forbidden" }, 403);
  }
  try {
    const access = await callAgentAccess(request);
    if (!access || (permission === "edit" && !access.canEdit)) {
      return json({ error: "Access denied.", code: "forbidden" }, 403);
    }
    // An organization change in another tab must not post the old draft to
    // the new organization or mix its calls into an already open studio.
    // This header can only narrow access. Dokploy selects the actual scope.
    if (request.headers.get("x-switchyard-call-org") !== access.scope) {
      return json({ error: "Workspace changed. Reload Call Agent Studio.", code: "forbidden" }, 403);
    }
    return await run(access);
  } catch (error) {
    return requestFailure(error);
  }
}
