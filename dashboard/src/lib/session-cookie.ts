/** Shared by the proxy and server-side readers without importing node:crypto. */
export const SESSION_COOKIE = "switchyard_session";

/**
 * Next's cookie map keeps the last duplicate, even a bare name. Reject
 * ambiguous callers before a route and a Server Action can pick different
 * accounts. Decode the value once, as Next does.
 */
export function requestSessionToken(headers: Headers): string | undefined {
  const matches = headers.get("cookie")?.split(/; */)
    .filter((part) => part.split("=", 1)[0].trim() === SESSION_COOKIE);
  if (matches?.length !== 1 || !matches[0].startsWith(`${SESSION_COOKIE}=`)) return undefined;
  try {
    return decodeURIComponent(matches[0].slice(SESSION_COOKIE.length + 1)) || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Trust the dashboard proxy's first forwarded scheme, or the explicit TLS
 * opt-in. Plain HTTP stays usable for localhost installs. Shared by dashboard
 * session issuance and clearing; Electron issues its own loopback HTTP cookie.
 */
export function shouldSecureCookie(
  forwardedProto: string | null | undefined,
  assumeHttps: string | undefined,
): boolean {
  return /^(1|true)$/i.test((assumeHttps ?? "").trim()) ||
    (forwardedProto ?? "").split(",")[0]?.trim().toLowerCase() === "https";
}
