import "server-only";
import { createHash } from "node:crypto";
import { authorizationFailure, unauthorized } from "../api-auth";
import { membershipForRequest, withVerifiedSession } from "../dokploy";
import { isDashboardMutation } from "../request-origin";
import { SESSION_COOKIE } from "../session";
import { canAdministerWorkspace } from "../workspace-access";

type Access = "catalog" | "manage" | "site-directory";
interface Actor {
  scope: string;
  role: "owner" | "admin" | "member" | "editor" | "viewer";
}

const maxBody = 128 * 1024;
class InvalidBody extends Error {}

export function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

/** Bound the actual stream, including chunked bodies. Do not normalize signed bytes. */
export async function readBody(request: Request, limit = maxBody): Promise<string> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" ||
      Number(request.headers.get("content-length")) > limit || !request.body) throw new InvalidBody();
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let size = 0;
  let body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return body + decoder.decode();
      size += value.length;
      if (size > limit) throw new InvalidBody();
      body += decoder.decode(value, { stream: true });
    }
  } catch {
    void reader.cancel().catch(() => {});
    throw new InvalidBody();
  } finally {
    reader.releaseLock();
  }
}

export async function readJson(request: Request): Promise<unknown> {
  try {
    return JSON.parse(await readBody(request), (key, value) => {
      if (key === "__proto__" || key === "prototype" || key === "constructor") throw new InvalidBody();
      return value;
    });
  } catch {
    // Never echo parser excerpts, which can contain passwords or webhook URLs.
    throw new InvalidBody();
  }
}

const forbidden = () => json({ error: "Access denied.", code: "forbidden" }, 403);

/** Ordinary members can read the stack catalog and their visible site directory.
 * Neither session.email nor client-supplied IDs, roles or headers grant access. */
async function authorize(request: Request, access: Access) {
  const read = request.method === "GET" || request.method === "HEAD";
  if (!read && !isDashboardMutation(request, { requireMatchingOrigin: true })) return forbidden();
  // A duplicate would let the raw request parser and Next's cookies() select
  // different principals for the permission check and the subsequent action.
  const cookies = request.headers.get("cookie")?.split(";") ?? [];
  if (cookies.filter(part => part.split("=", 1)[0].trim() === SESSION_COOKIE).length !== 1) return unauthorized();
  try {
    const { principal, role, userId, organizationId } = await membershipForRequest(request);
    const catalog = access === "catalog" && role === "member";
    const directory = access === "site-directory" && (role === "member" || role === "editor" || role === "viewer");
    if (!canAdministerWorkspace(role) && !(read && (catalog || directory))) {
      return forbidden();
    }
    if (typeof userId !== "string" || !/^[\w-]{1,128}$/.test(userId) ||
        typeof organizationId !== "string" || !organizationId) return forbidden();
    const scope = createHash("sha256").update(JSON.stringify([organizationId, userId])).digest("hex");
    const actor: Actor = { role, scope };
    return { principal, actor, organizationId, userId };
  } catch (error) {
    return authorizationFailure(error);
  }
}

/** Rendering code receives only the role and opaque scope, never credentials. */
export async function platformActor(request: Request, access: Access): Promise<Actor | Response> {
  const result = await authorize(request, access);
  return result instanceof Response ? result : result.actor;
}

export async function platformRoute(
  request: Request, access: Access,
  handle: (actor: Actor, organizationId: string, authority: {
    userId: string;
    tree: Awaited<ReturnType<typeof membershipForRequest>>["principal"]["tree"];
  }) => Promise<Response>,
): Promise<Response> {
  const result = await authorize(request, access);
  if (result instanceof Response) return result;
  try {
    // Pin nested RPCs to the exact session that passed the membership check.
    return await withVerifiedSession(result.principal, () => handle(result.actor, result.organizationId, {
      userId: result.userId, tree: result.principal.tree,
    }));
  } catch (error) {
    if (error instanceof InvalidBody) return json({ error: "Send a valid JSON request up to 128 KiB." }, 400);
    return authorizationFailure(error);
  }
}
