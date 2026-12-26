import "server-only";

import { OTHER_PAGE_MESSAGE } from "./action-call";
import { authorizationFailure, unauthorized } from "./api-auth";
import { verifySessionForRequest } from "./dokploy";
import { isDashboardMutation } from "./request-origin";
import { sessionFromRequest } from "./session";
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

const BODY_LIMIT = 128 * 1024;
const tooLarge = () => wireJson({ error: "Request too large.", code: "too_large" }, 400);

// Run only after JSON.parse has verified the grammar. Inspect the original
// tokens because parsing silently keeps the last duplicate key and rounds
// numbers (including fractional costs close to the safe integer limit).
function unambiguousFields(text: string): boolean {
  const stack: Set<string>[] = [];
  // Consume each string in full, including escaped quotes and backslashes.
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"\s*(:)?|[{}[\]]/g)) {
    const token = match[0];
    if (token === "{" || token === "[") {
      if (stack.length >= 40) return false; // envelope plus the 32-level payload
      stack.push(new Set());
    } else if (token === "}" || token === "]") {
      stack.pop();
    } else if (match[1]) {
      const key: string = JSON.parse(token.slice(0, -1));
      const fields = stack.at(-1)!;
      if (fields.has(key)) return false;
      fields.add(key);
      if (stack.length === 1 && key === "estimatedCostMicroUsd" &&
          !/^\s*(?:0|[1-9]\d{0,15})\s*[,}]/.test(text.slice(match.index + token.length))) return false;
    }
  }
  return true;
}

// Count the actual bytes as well as any declared length, including chunked bodies.
async function readBody(request: Request): Promise<Body | Response> {
  const declared = request.headers.get("content-length");
  if (declared !== null && !/^\d+$/.test(declared)) return invalid();
  if (Number(declared) > BODY_LIMIT) return tooLarge();
  if (!request.body || request.body.locked || request.bodyUsed) return invalid();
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
    if (declared !== null && size !== Number(declared)) return invalid();
    text += decoder.decode();
    const body: unknown = JSON.parse(text);
    if (!isRecord(body) || !unambiguousFields(text)) return invalid();
    // Optional fields (including a preview classification or project selector)
    // must never be inherited from Object.prototype.
    return Object.setPrototypeOf(body, null);
  } catch {
    return invalid();
  } finally {
    // A cloned request may have another reader. Do not wait for it to drain.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

const publicErrors = new Set([
  "INVALID_ENVELOPE", "ENVELOPE_NOT_FOUND", "DELIVERY_CONFLICT", "RECEIPT_RETAINED",
  "NOT_DEAD_LETTERED", "HOP_LIMIT_REACHED", "REPLAY_EXPIRED", "WIRE_STORAGE_FULL",
  "WIRE_BUS_UNAVAILABLE", "WIRE_STORAGE_UNAVAILABLE", "WIRE_STORAGE_BUSY",
]);

/** Revalidate the caller's own project.all grant before touching either singleton. */
export async function wireRequest(request: Request, run: (context: WireRequest) => Response | Promise<Response>): Promise<Response> {
  try {
    const mutation = request.method === "POST";
    // Authenticate before consuming a body. Recheck upstream grants only once
    // the upload has finished, so a slow client cannot hold a revoked grant.
    if (mutation && !sessionFromRequest(request)) return unauthorized();
    if (mutation && !isDashboardMutation(request, { requireMatchingOrigin: true })) {
      return wireJson({ error: OTHER_PAGE_MESSAGE, code: "forbidden" }, 403);
    }

    const body: Body | Response = mutation ? await readBody(request) : Object.create(null);
    if (body instanceof Response) return body;
    const { tree } = await verifySessionForRequest(request);
    // Build grants from unambiguous project/environment pairs. Do not let the
    // order of duplicate project rows decide whose receipts can be replayed.
    const grants = new Map<string, string[]>();
    const seen = new Set<string>();
    for (const p of tree) {
      if (!Object.hasOwn(p, "projectId") || !isWireId(p.projectId)) continue;
      if (seen.has(p.projectId)) {
        grants.delete(p.projectId);
        continue;
      }
      seen.add(p.projectId);
      if (!Object.hasOwn(p, "environments") || p.environments.some(e =>
        !e || !Object.hasOwn(e, "environmentId") || (e.projectId !== undefined && e.projectId !== p.projectId))) continue;
      const ids = p.environments.map(e => e.environmentId).filter(isWireId);
      if (new Set(ids).size === ids.length) grants.set(p.projectId, ids);
    }
    if (!grants.size) return forbidden();

    const query = new URL(request.url).searchParams;
    for (const key of ["projectId", "environmentId"]) {
      const selectors = query.getAll(key);
      if (selectors.length > 1) return invalid();
      if (!mutation || !selectors.length) continue;
      if (body[key] !== undefined && body[key] !== selectors[0]) return forbidden();
      body[key] = selectors[0];
    }

    const project = (id: unknown): ProjectScope | Response => {
      if (!isWireId(id)) return invalid();
      if (body.projectId !== undefined && body.projectId !== id) return forbidden();
      const environmentIds = grants.get(id);
      if (!environmentIds) return forbidden();
      const selected = mutation ? body.environmentId : query.get("environmentId") ?? undefined;
      if (selected !== undefined && (!isWireId(selected) || !environmentIds.includes(selected))) return forbidden();
      // The Dokploy project is the tenant boundary. Never key a lookup or
      // derive a tenant HMAC from the client's claimed tenant or session email.
      return {
        projectId: id,
        tenantId: id,
        environmentIds: selected === undefined ? environmentIds : [selected],
      };
    };
    return await run({ body, query, project });
  } catch (error) {
    if (error instanceof WireBusError) {
      const { code, status } = error;
      if (status === 403) return forbidden();
      if (status === 413 || code === "PAYLOAD_TOO_LARGE" || code === "TRACE_TOO_LARGE") return tooLarge();
      if (publicErrors.has(code) && Number.isInteger(status) && status >= 400 && status <= 599) {
        return wireJson({ error: "Wire request failed.", code }, status);
      }
    }
    return authorizationFailure(error);
  }
}
