import { shouldSecureCookie } from "./session-cookie";

/** Require positive evidence of a same-origin mutation, including at sign-in. */
export function isDashboardMutation(
  { headers, url }: Request,
  { requireMatchingOrigin = false }: { requireMatchingOrigin?: boolean } = {},
): boolean {
  const site = headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && (requireMatchingOrigin || site !== "none")) return false;

  const origin = headers.get("origin");
  if (origin === null) return site === "same-origin";
  if (!URL.canParse(origin)) return false;
  const source = new URL(origin);
  if (!["http:", "https:"].includes(source.protocol) || source.origin !== origin.toLowerCase()) return false;

  // The browser compares public origins before a proxy rewrites the host.
  // Sensitive APIs also require an explicit Origin, when present, to agree
  // with the public URL or one of the preserved proxy host headers below.
  if (site === "same-origin" && !requireMatchingOrigin) return true;

  // Plain HTTP browsers may send only Origin. A proxy can preserve the public
  // address in the request URL, Host, or the first forwarded host.
  const target = new URL(url);
  const proto = headers.get("x-forwarded-proto")?.split(",")[0].trim().toLowerCase();
  const secure = shouldSecureCookie(proto, process.env.SWITCHYARD_ASSUME_HTTPS) || target.protocol === "https:";
  if (secure || proto === "http" || source.host === target.host) {
    if (source.protocol !== (secure ? "https:" : "http:")) return false;
  }
  if (source.host === target.host) return true;
  const forwarded = headers.get("x-forwarded-host")?.split(",")[0].trim();
  const defaultPort = source.protocol === "https:" ? "443" : "80";
  return [headers.get("host"), forwarded].some((candidate) => {
    const host = candidate?.toLowerCase();
    return host === source.host || (!source.port && host === `${source.hostname}:${defaultPort}`);
  });
}
