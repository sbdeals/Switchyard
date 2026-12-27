/**
 * Only these detached clients can reach a credential verifier without a
 * dashboard session. This checks the transport, never the credential itself.
 * Node fetch sets Sec-Fetch-Mode even for a non-browser request.
 */
export function isDeviceTransport(request: Request): boolean {
  const { headers, method } = request;
  if (["cookie", "origin", "next-action", "referer", "sec-fetch-site", "sec-fetch-user", "sec-fetch-dest"]
    .some(key => headers.has(key))) return false;
  const { pathname, search } = new URL(request.url);
  if (search) return false;
  const bearer = headers.get("authorization") ?? "";
  if (method === "POST" && headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return false;
  }
  if (pathname === "/api/devices/worker") {
    return method === "POST" && /^Bearer [A-Za-z0-9_-]{16,160}$/.test(bearer);
  }
  return pathname === "/api/devices" && (method === "POST" || method === "GET") &&
    /^Bearer sy_team_[A-Za-z0-9_-]{43}$/.test(bearer);
}
