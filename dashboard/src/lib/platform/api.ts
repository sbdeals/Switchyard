import "server-only";
import { createHash } from "node:crypto";
import { authorizationFailure, unauthorized } from "../api-auth";
import { membershipForRequest } from "../dokploy";
import { isDashboardMutation } from "../request-origin";
import { SESSION_COOKIE } from "../session";

type Access = "catalog" | "manage";
interface Actor {
  scope: string;
  role: "owner" | "admin" | "member";
}

const maxBody = 128 * 1024;
class InvalidBody extends Error {}

export function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

/** Bound the actual stream, including chunked bodies. Do not normalize signed bytes. */
export async function readBody(request: Request): Promise<string> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" ||
      Number(request.headers.get("content-length")) > maxBody || !request.body) throw new InvalidBody();
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let size = 0;
  let body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return body + decoder.decode();
      size += value.length;
      if (size > maxBody) throw new InvalidBody();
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

/** Only the public stack definitions can be viewed by ordinary members.
 * Neither session.email nor client-supplied IDs, roles or headers grant access. */
export async function platformActor(request: Request, access: Access): Promise<Actor | Response> {
  const read = request.method === "GET" || request.method === "HEAD";
  if (!read && !isDashboardMutation(request)) return forbidden();
  // A duplicate would let the raw request parser and Next's cookies() select
  // different principals for the permission check and the subsequent action.
  const cookies = request.headers.get("cookie")?.split(";") ?? [];
  if (cookies.filter(part => part.split("=", 1)[0].trim() === SESSION_COOKIE).length !== 1) return unauthorized();
  try {
    const membership = await membershipForRequest(request);
    const role = membership?.role;
    if (role !== "owner" && role !== "admin" && !(role === "member" && access === "catalog" && read)) {
      return forbidden();
    }
    const user = membership?.userId;
    const organization = membership?.organizationId;
    if (typeof user !== "string" || !user.trim() ||
        typeof organization !== "string" || !organization.trim()) return forbidden();
    const scope = createHash("sha256").update(JSON.stringify([organization, user])).digest("hex");
    return { role, scope };
  } catch (error) {
    return authorizationFailure(error);
  }
}

export async function platformRoute(
  request: Request, access: Access, handle: (actor: Actor) => Promise<Response>,
): Promise<Response> {
  const actor = await platformActor(request, access);
  if (actor instanceof Response) return actor;
  try {
    return await handle(actor);
  } catch (error) {
    if (error instanceof InvalidBody) return json({ error: "Send a valid JSON request up to 128 KiB." }, 400);
    return authorizationFailure(error);
  }
}
