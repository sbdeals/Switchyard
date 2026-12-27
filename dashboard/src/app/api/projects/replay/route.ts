import { authorizationFailure } from "@/lib/api-auth";
import { replayIdentitiesForRequest, ReplayScopeTooLarge } from "@/lib/dokploy";
import { REPLAY_RANGES, REPLAY_SERVICE_LIMIT, type ReplayHistory, type ReplayRange } from "@/lib/replay/types";
import { queryReplayObservations, storeEnabled } from "@/lib/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "private, no-store" };

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const projectId = params.get("projectId");
  const environmentId = params.get("environmentId");
  const range = params.get("range") as ReplayRange | null;
  if (params.size !== 3 || !projectId || !environmentId ||
      ![projectId, environmentId].every((id) => /^[\w-]{1,128}$/.test(id)) ||
      !range || !Object.hasOwn(REPLAY_RANGES, range)) {
    return Response.json({ error: "Select a project, environment and replay range." }, { status: 400, headers });
  }

  const scope = new AbortController();
  const signal = AbortSignal.any([request.signal, scope.signal, AbortSignal.timeout(12_000)]);
  try {
    const identities = await replayIdentitiesForRequest(request, projectId, environmentId, signal);
    signal.throwIfAborted();
    const until = Date.now();
    const enabled = storeEnabled();
    const rows = enabled && identities.length ? await queryReplayObservations(identities, range, until) : [];
    signal.throwIfAborted();
    const allowed = new Set(identities.map(({ id }) => id));
    return Response.json({
      range, until,
      store: !enabled ? "off" : rows === null ? "unavailable" : "ready",
      observations: (rows ?? []).filter((row) => allowed.has(row.id))
        .map(({ id, ts, health, running, total, cpu, memory, errors, samples }) =>
          ({ id, ts, health, running, total, cpu, memory, errors, samples })),
    } satisfies ReplayHistory, { headers });
  } catch (error) {
    if (error instanceof ReplayScopeTooLarge) {
      return Response.json({
        error: `Replay history supports up to ${REPLAY_SERVICE_LIMIT} services per environment.`, code: "too_large",
      }, { status: 422, headers });
    }
    const response = authorizationFailure(error);
    response.headers.set("Cache-Control", headers["Cache-Control"]);
    return response;
  } finally {
    // Cancel other in-flight lookups immediately on an authorization failure.
    scope.abort();
  }
}
