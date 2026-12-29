/**
 * Request gate for the whole dashboard.
 *
 * NOTE ON THE FILENAME: Next.js 16 deprecated `middleware.ts` and renamed the
 * convention to `proxy.ts` (verified against node_modules/next/dist/docs —
 * `app/api-reference/file-conventions/proxy.md`). Same job as the old middleware: it runs
 * before every matched route, including Server Actions (which POST to the route
 * that uses them) and API/SSE routes.
 *
 * For sign-in this is a COARSE gate: it only checks that a Switchyard session
 * cookie is present. The cookie is validated (decrypted + authenticated) on the actual
 * data path in src/lib/session.ts / src/lib/dokploy.ts, which redirects to
 * /login if it is forged or expired. Per the Next docs, auth is verified again
 * inside server code rather than trusting the proxy alone.
 */
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { isUnseen } from "@/agent/lib/core/way-header";
import { gatewayRefusal, isGatewayPath, isUploadPath, NEEDS_KEY } from "@/agent/lib/gateway/entrance";
import { OTHER_PAGE_MESSAGE, SESSION_EXPIRED_MESSAGE } from "@/lib/action-call";
import { isDashboardMutation } from "@/lib/request-origin";
import { isMachineWebhook } from "@/lib/platform/webhook";
import { requestSessionToken, SESSION_COOKIE } from "@/lib/session-cookie";
import { safeNextPath } from "@/lib/deeplink";

/**
 * Paths reachable without a session:
 *  - /login          the sign-in page AND its Server Action POST target
 *  - /api/health     the installer's liveness/deep probe (shallow + ?deep=1)
 *  - /api/session/expired clears stale sessions before returning to /login
 * Next static assets are excluded by the matcher below, so the login page can
 * load its CSS/JS while unauthenticated.
 */
function isPublic(pathname: string): boolean {
  return pathname === "/login" || pathname === "/api/health" || pathname === "/api/session/expired";
}

export function authDecision(
  pathname: string,
  method: string,
  hasSession: boolean,
  hasActionHeader: boolean,
): "allow" | "unauthorized" | "expired-action" | "login" {
  if (isPublic(pathname) || hasSession) return "allow";
  // A Next-Action header must never bypass authentication on an API route.
  if (pathname === "/api" || pathname.startsWith("/api/")) return "unauthorized";
  if (method === "POST" && hasActionHeader) return "expired-action";
  if (hasActionHeader) return "unauthorized";
  return "login";
}

export function proxy(request: NextRequest): NextResponse {
  const { pathname } = request.nextUrl;
  // A request queued during startup may predate the session network check.
  const noStore = { "Cache-Control": "no-store" };
  if (isUnseen(request.headers)) return new NextResponse("Switchyard has just started. Try again.", { status: 503, headers: noStore });
  // The only Agent clients without a browser session are programs. The route
  // rechecks this boundary and validates a scoped key or a one-time ticket.
  const upload = request.method === "PUT" && isUploadPath(pathname);
  if (upload || isGatewayPath(pathname)) {
    const refusal = gatewayRefusal(request.headers, !upload);
    return refusal ? NextResponse.json({ error: refusal.error }, {
      status: refusal.status,
      headers: { ...noStore, ...(refusal.status === 401 && { "WWW-Authenticate": "Bearer" }) },
    }) : NextResponse.next({ headers: noStore });
  }
  if (pathname === "/.well-known/oauth-protected-resource/api/agent/mcp" ||
      pathname === "/.well-known/oauth-authorization-server" || pathname === "/register") {
    return NextResponse.json({ error: NEEDS_KEY }, { status: 404, headers: noStore });
  }
  // Detached deliveries have no browser credentials. Only the dedicated POST
  // handler can consume them, after checking the HMAC and reserving replay IDs.
  if (isMachineWebhook(request)) return NextResponse.next({ headers: { "Cache-Control": "no-store" } });
  const wireApi = pathname.startsWith("/api/wires/") || pathname.startsWith("/api/compute-router/");
  const agentApi = pathname === "/api/agent-sessions" || pathname.startsWith("/api/agent-sessions/") ||
    pathname.startsWith("/api/agent/");
  const token = requestSessionToken(request.headers);
  const hasSession = !!token && token === request.cookies.get(SESSION_COOKIE)?.value;
  const decision = authDecision(
    pathname,
    request.method,
    hasSession,
    request.headers.has("next-action"),
  );
  if ((!wireApi || decision === "allow") && !["GET", "HEAD", "OPTIONS"].includes(request.method)
      && !isDashboardMutation(request, { requireMatchingOrigin: wireApi || agentApi })) {
    return pathname.startsWith("/api/")
      ? NextResponse.json({ error: OTHER_PAGE_MESSAGE, code: "forbidden" },
        { status: 403, headers: { "Cache-Control": "no-store" } })
      // As below, Next's action client only shows the text of a text/plain answer.
      : new NextResponse(OTHER_PAGE_MESSAGE, { status: 403, headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" } });
  }
  if (decision === "allow") {
    // Cover framework-generated responses too, including unsupported methods.
    if (pathname.startsWith("/api/")) return NextResponse.next({ headers: { "Cache-Control": "no-store" } });
    // Next also compares Origin with the first forwarded host on Server
    // Actions. Pass the validated public host upstream if a proxy rewrote it.
    const origin = request.headers.get("origin");
    if (request.method === "POST" && origin) {
      const host = new URL(origin).host;
      const forwarded = request.headers.get("x-forwarded-host")?.split(",")[0].trim();
      if (host !== (forwarded || request.headers.get("host"))) {
        const headers = new Headers(request.headers);
        headers.set("x-forwarded-host", host);
        return NextResponse.next({ request: { headers } });
      }
    }
    return NextResponse.next();
  }

  if (decision === "expired-action") {
    // Next's action client preserves a text/plain error body (with this exact
    // content type). callAction catches it and keeps the editor mounted. JSON
    // would become the generic "unexpected response" error seen in E2E-028.
    return new NextResponse(SESSION_EXPIRED_MESSAGE, {
      status: 401,
      headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" },
    });
  }

  if (decision === "unauthorized") {
    return NextResponse.json(
      { error: "Unauthorized. Sign in at /login." },
      { status: 401, headers: { "Cache-Control": "no-store" } },
    );
  }

  // If the cookie map selected a token but the raw header was ambiguous,
  // direct the browser through recovery to avoid a /login redirect loop.
  const loginUrl = new URL(request.cookies.has(SESSION_COOKIE) ? "/api/session/expired" : "/login", request.url);
  loginUrl.searchParams.set("next", safeNextPath(pathname + request.nextUrl.search));
  return NextResponse.redirect(loginUrl, { headers: { "Cache-Control": "no-store" } });
}

export const config = {
  // Run on everything except Next internals and static assets. API and Server
  // Action requests are intentionally covered so the gate applies to them too.
  matcher: ["/((?!_next/static/|_next/image$|favicon\\.ico$).*)"],
};
