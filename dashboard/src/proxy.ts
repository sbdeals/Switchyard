/**
 * Request gate for the whole dashboard.
 *
 * NOTE ON THE FILENAME: Next.js 16 deprecated `middleware.ts` and renamed the
 * convention to `proxy.ts` (verified against node_modules/next/dist/docs —
 * `03-file-conventions/proxy.md`). Same job as the old middleware: it runs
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
import { OTHER_PAGE_MESSAGE, SESSION_EXPIRED_MESSAGE } from "@/lib/action-call";
import { isDashboardMutation } from "@/lib/request-origin";

import { safeNextPath } from "@/lib/deeplink";

// Mirror of SESSION_COOKIE in src/lib/session.ts (kept a literal so the proxy
// bundle stays free of node:crypto).
const SESSION_COOKIE = "switchyard_session";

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
  // Only this machine-to-machine POST has its own authentication. The handler
  // verifies a signed timestamp, nonce and payload before accessing any agent.
  // Keep browser sessions and Server Actions on the normal origin/auth path.
  if (pathname === "/api/call-agent/webhook" && !request.nextUrl.search && request.method === "POST" &&
      !request.cookies.has(SESSION_COOKIE) && !request.headers.has("next-action") &&
      !request.headers.has("origin") && !request.headers.has("sec-fetch-site")) {
    return NextResponse.next();
  }
  if (!["GET", "HEAD", "OPTIONS"].includes(request.method) && !isDashboardMutation(request)) {
    return pathname.startsWith("/api/")
      ? NextResponse.json({ error: OTHER_PAGE_MESSAGE, code: "forbidden" }, { status: 403 })
      // As below, Next's action client only shows the text of a text/plain answer.
      : new NextResponse(OTHER_PAGE_MESSAGE, { status: 403, headers: { "Content-Type": "text/plain" } });
  }
  const decision = authDecision(
    pathname,
    request.method,
    request.cookies.has(SESSION_COOKIE),
    request.headers.has("next-action"),
  );

  if (decision === "allow") {
    if (!pathname.startsWith("/api/") && (request.method === "GET" || request.method === "HEAD")) {
      // Client-side navigation keeps the initial document's framing policy.
      // Protect every page from which a visitor can reach the Studio.
      const response = NextResponse.next();
      response.headers.set("Content-Security-Policy", "frame-ancestors 'none'");
      response.headers.set("X-Frame-Options", "DENY");
      return response;
    }
    // Next also compares Origin with the first forwarded host on Server
    // Actions. Pass the validated public host upstream if a proxy rewrote it.
    const origin = request.headers.get("origin");
    if (request.method === "POST" && !pathname.startsWith("/api/") && origin) {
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
      { status: 401 },
    );
  }

  const loginUrl = new URL("/login", request.url);
  loginUrl.searchParams.set("next", safeNextPath(pathname + request.nextUrl.search));
  return NextResponse.redirect(loginUrl);
}

export const config = {
  // Run on everything except Next internals and static assets. API and Server
  // Action requests are intentionally covered so the gate applies to them too.
  matcher: ["/((?!_next/static/|_next/image$|favicon\\.ico$).*)"],
};
