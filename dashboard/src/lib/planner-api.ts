import "server-only";
import { OTHER_PAGE_MESSAGE } from "./action-call";
import { requireApiSession } from "./api-auth";
import { isDashboardMutation } from "./request-origin";

// Allow room for JSON escaping around a bounded source file.
const MAX_BODY_BYTES = 256 * 1024;
const headers = { "Cache-Control": "private, no-store" };

export class PlannerPayloadTooLarge extends Error {}

async function readBody(request: Request): Promise<unknown> {
  const length = request.headers.get("content-length");
  if (length !== null && !/^\d+$/.test(length)) throw new Error();
  if (Number(length) > MAX_BODY_BYTES) throw new PlannerPayloadTooLarge();
  if (!request.body) throw new Error();

  // Enforce the actual byte limit even for chunked or misreported requests.
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) throw new PlannerPayloadTooLarge();
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/**
 * Account-level dry runs. The only inputs are caller-supplied documents.
 * Never accept a project, user or service selector or access managed resources.
 */
export async function plannerPost(
  request: Request,
  fields: readonly string[],
  invalidMessage: string,
  plan: (body: Record<string, unknown>) => unknown,
): Promise<Response> {
  if (!isDashboardMutation(request)) {
    return Response.json({ error: OTHER_PAGE_MESSAGE, code: "forbidden" }, { status: 403, headers });
  }
  const denial = await requireApiSession(request);
  if (denial) return denial;

  const type = request.headers.get("content-type") ?? "";
  const encoding = request.headers.get("content-encoding") ?? "identity";
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(type) || encoding !== "identity") {
    return Response.json({ error: "Send UTF-8 JSON.", code: "unsupported_media_type" }, { status: 415, headers });
  }
  try {
    const body = await readBody(request);
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some((key) => !fields.includes(key))) throw new Error();
    return Response.json(plan(body as Record<string, unknown>), { headers });
  } catch (error) {
    // JSON, YAML and TOML parser exceptions can contain literal credentials.
    if (error instanceof PlannerPayloadTooLarge) {
      return Response.json({ error: "Planner input is too large.", code: "too_large" }, { status: 413, headers });
    }
    return Response.json({ error: invalidMessage, code: "invalid_input" }, { status: 400, headers });
  }
}
