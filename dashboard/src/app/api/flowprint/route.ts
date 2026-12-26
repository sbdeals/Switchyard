import { OTHER_PAGE_MESSAGE } from "@/lib/action-call";
import { authorizationFailure } from "@/lib/api-auth";
import { request as dokploy, verifySessionForRequest } from "@/lib/dokploy";
import { InputError } from "@/lib/flowprint/normalize";
import { isFlowRequest, readFlowprint } from "@/lib/flowprint/postgres.server";
import { isDashboardMutation } from "@/lib/request-origin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BYTES = 4096;
function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "private, no-store" } });
}

// Only three column names and a table reference cross the wire. Enforce the
// cap even for streamed bodies or a misleading Content-Length.
async function readBody(request: Request): Promise<unknown> {
  const tooLarge = () => json({ error: "Choose a smaller request." }, 413);
  if (Number(request.headers.get("content-length")) > MAX_BYTES) return tooLarge();
  const reader = request.body?.getReader();
  if (!reader) return null;
  const bytes = new Uint8Array(MAX_BYTES);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return tooLarge();
      }
      bytes.set(value, size);
      size += value.length;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

interface PostgresDetail {
  postgresId: string;
  serverId: string | null;
  server?: unknown;
  appName: string;
}

export async function POST(request: Request) {
  if (!isDashboardMutation(request)) return json({ error: OTHER_PAGE_MESSAGE, code: "forbidden" }, 403);
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return json({ error: "Expected a JSON request." }, 415);
  }
  const body = await readBody(request);
  if (body instanceof Response) return body;
  if (!isFlowRequest(body)) return json({ error: "Choose a valid data source and three distinct columns." }, 400);

  const denied = () => json({ error: "Local Postgres service unavailable.", code: "forbidden" }, 403);
  let appName: string;
  try {
    // No cached names or client-provided Docker targets. Both operations must
    // verify the current user's service tree and exact Postgres detail.
    const { tree } = await verifySessionForRequest(request);
    const owned = tree.some((project) => project.environments.some((env) =>
      env.postgres?.some((database) => database.postgresId === body.serviceId)));
    if (!owned) return denied();
    const detail = await dokploy<PostgresDetail>(`postgres.one?postgresId=${encodeURIComponent(body.serviceId)}`);
    if (detail?.postgresId !== body.serviceId || detail.serverId !== null || detail.server != null ||
        typeof detail.appName !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(detail.appName)) return denied();
    appName = detail.appName;
  } catch (error) {
    return authorizationFailure(error);
  }

  try {
    return json(await readFlowprint(appName, body));
  } catch (error) {
    if (error instanceof InputError) return json({ error: error.message }, 422);
    return json({ error: "Postgres is unavailable. Check the local service and try again." }, 503);
  }
}
