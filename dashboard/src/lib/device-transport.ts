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
  if (pathname === "/api/devices/relay") {
    return method === "POST" && /^Bearer sy_device_[A-Za-z0-9_-]{43}$/.test(bearer);
  }
  if (pathname === "/api/devices/worker") {
    return method === "POST" && /^Bearer [A-Za-z0-9_-]{16,160}$/.test(bearer);
  }
  return pathname === "/api/devices" && (method === "POST" || method === "GET") &&
    /^Bearer sy_team_[A-Za-z0-9_-]{43}$/.test(bearer);
}

/** Sensitive setup is allowed over TLS and on a literal loopback origin. */
export function secureDashboardOrigin(origin: string): boolean {
  if (!URL.canParse(origin)) return false;
  const url = new URL(origin);
  return origin === url.origin && (url.protocol === "https:" ||
    (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)));
}

/** Pair with the usual session and matching-Origin checks for browser writes.
 * Use the public address preserved by the same proxy as session issuance. */
export function secureDashboardRequest(request: Request): boolean {
  const { headers } = request;
  const origin = headers.get("origin");
  if (origin !== null && !secureDashboardOrigin(origin)) return false;
  const target = new URL(request.url);
  const proto = headers.get("x-forwarded-proto")?.split(",")[0].trim().toLowerCase();
  const host = headers.get("x-forwarded-host")?.split(",")[0].trim() ?? headers.get("host") ?? target.host;
  const tls = proto === "https" || target.protocol === "https:" ||
    /^(1|true)$/i.test(process.env.SWITCHYARD_ASSUME_HTTPS?.trim() ?? "");
  if (tls) return true;
  return (!proto || proto === "http") && secureDashboardOrigin("http://" + host.toLowerCase());
}
