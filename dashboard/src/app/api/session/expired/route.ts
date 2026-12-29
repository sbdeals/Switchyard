import { NextResponse } from "next/server";

import { safeNextPath } from "@/lib/deeplink";
import { SESSION_COOKIE, sessionFromRequest } from "@/lib/session";
import { forgetOwner } from "@/agent/lib/core/owner";
import { shouldSecureCookie } from "@/lib/session-cookie";

export const dynamic = "force-dynamic";

// Server Components cannot delete cookies during render, so recover here.
export function GET(request: Request) {
  const session = request.headers.has("cookie") && sessionFromRequest(request);
  if (session) forgetOwner(session);
  const next = new URL(request.url).searchParams.get("next");
  const query = new URLSearchParams({ expired: "1" });
  if (next !== null) query.set("next", safeNextPath(next));
  // Only the path: in the container, request.url begins with http://0.0.0.0:3001 and not
  // with the address that people open.
  const response = new NextResponse(null, { status: 307, headers: { Location: `/login?${query}` } });
  response.cookies.set(SESSION_COOKIE, "", {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: shouldSecureCookie(request.headers.get("x-forwarded-proto"), process.env.SWITCHYARD_ASSUME_HTTPS),
    maxAge: 0,
    expires: new Date(0),
  });
  response.headers.set("Cache-Control", "no-store");
  return response;
}
