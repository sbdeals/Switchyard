import { ping } from "@/lib/dokploy";
import { NEEDS_OWNER } from "@/lib/dokploy-system-key";

// Never cache — the whole point is a live readiness signal.
export const dynamic = "force-dynamic";

// This endpoint is public. Preserve the retry and repair hints used by the
// installer without ever sending upstream exception text or response bodies.
function probeError(error: unknown): string {
  if (error instanceof Error) {
    if (error.message === NEEDS_OWNER) return NEEDS_OWNER;
    if (error.name === "TimeoutError") return "Dokploy request timeout.";
    if (error.message === "fetch failed") return "Dokploy fetch failed.";
    if (error.message === "Dokploy rejected the request origin.") return "Dokploy rejected the request origin.";
    const failure = /^Dokploy (sign-in|project\.all) failed \(([45]\d{2})\)/.exec(error.message);
    if (failure) return `Dokploy ${failure[1]} failed (${failure[2]}).`;
  }
  return "Dokploy health check failed.";
}

const headers = { "Cache-Control": "no-store" };

/**
 * Health probe for the container HEALTHCHECK and the `switchyard` CLI.
 *
 * GET /api/health          -> shallow: the Next.js server is up.
 * GET /api/health?deep=1   -> also signs into Dokploy and lists projects,
 *                             proving credentials + network end to end.
 */
export async function GET(req: Request) {
  const deep = new URL(req.url).searchParams.get("deep") === "1";
  if (!deep) {
    return Response.json({ ok: true, version: process.env.SWITCHYARD_VERSION ?? "dev" }, { headers });
  }
  try {
    await ping();
    return Response.json({ ok: true, dokploy: true }, { headers });
  } catch (e) {
    return Response.json(
      { ok: false, dokploy: false, error: probeError(e) },
      { status: 503, headers },
    );
  }
}
