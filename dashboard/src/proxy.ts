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
import { SESSION_EXPIRED_MESSAGE } from "@/lib/action-call";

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

const OTHER_PAGE_MESSAGE =
  "Nothing was changed, because this request didn't come from a page of this dashboard. Open the dashboard and try again there. Behind a reverse proxy, the proxy must pass on the Host header.";

/**
 * Requests that change something are only accepted from the dashboard's own
 * pages. Browsers name the sender in Sec-Fetch-Site, or only in Origin if the
 * dashboard has a plain HTTP address. Command-line tools send neither.
 */
function isOwnRequest({ method, headers }: NextRequest): boolean {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
  const site = headers.get("sec-fetch-site");
  if (site !== null) return site === "same-origin" || site === "none";
  const origin = headers.get("origin");
  if (origin === null) return true;
  if (!URL.canParse(origin)) return false; // Browsers also send the word "null".
  const { host } = new URL(origin);
  // A reverse proxy passes on the address that people open in one of these.
  return host === headers.get("host") || host === headers.get("x-forwarded-host")?.split(",")[0].trim();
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
  if (!isOwnRequest(request)) {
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

  if (decision === "allow") return NextResponse.next();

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
