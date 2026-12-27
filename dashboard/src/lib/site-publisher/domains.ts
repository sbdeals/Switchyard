import "server-only";
import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import { isValidDomainHost } from "@/lib/domain-status";
import type { AppDomain } from "@/lib/dokploy";
import { assertPublicUrl, publicAddresses, publicRequest } from "@/lib/platform/network";
import type { DomainChecklist, ProbeSample, RedirectRule } from "./model";
import { validId } from "./validation";

export function safeSitePath(domain: AppDomain): boolean {
  const path = domain.path || "/";
  if (typeof path !== "string" || path.length > 256 || !/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]*$/.test(path)) return false;
  // Webhook paths may both carry a credential and trigger an action on GET.
  return !/\/(?:api\/deploy|(?:web)?hooks?)\/.+/i.test(path);
}

/** Derive the entire target from the selected application's configured binding. */
export function targetUrl(domain: AppDomain): string | null {
  if (!validId(domain.domainId) || !isValidDomainHost(domain.host) || isIP(domain.host) || !safeSitePath(domain)) return null;
  const path = domain.path || "/";
  try {
    const url = assertPublicUrl(`${domain.https ? "https" : "http"}://${domain.host}${path}`);
    if (url.hostname !== domain.host.toLowerCase() || isIP(url.hostname)) return null;
    return url.href;
  } catch {
    return null;
  }
}

function redirectPair(host: string, redirect: RedirectRule) {
  if (redirect === "none") return { redirectFrom: null, redirectTo: null };
  const apex = host.replace(/^www\./, "");
  const www = `www.${apex}`;
  return redirect === "www" ? { redirectFrom: apex, redirectTo: www } : { redirectFrom: www, redirectTo: apex };
}

/** Check only configured sibling hosts and inspect the first response, never follow a Location. */
async function checkRedirect(hosts: string[], from: string | null, to: string | null) {
  if (!from || !to) return true;
  if (!hosts.includes(from) || !hosts.includes(to)) return false;
  const response = await publicRequest(`https://${from}/`, { method: "HEAD" }).catch(() => null);
  return response?.redirectOrigin === `https://${to}`;
}

export async function checkDomain(
  url: string, redirect: RedirectRule, configuredHosts: string[], expectedIp?: string,
): Promise<DomainChecklist> {
  const { hostname, protocol } = assertPublicUrl(url);
  const { redirectFrom, redirectTo } = redirectPair(hostname, redirect);
  const resolver = new Resolver({ timeout: 2000, tries: 1 });
  const [addresses, aliases, response, redirectReady] = await Promise.all([
    publicAddresses(hostname).catch(() => [] as string[]),
    resolver.resolveCname(hostname).catch(() => []),
    protocol === "https:" ? publicRequest(url, { method: "HEAD" }).catch(() => null) : null,
    checkRedirect(configuredHosts, redirectFrom, redirectTo),
  ]);
  const dns = {
    a: addresses.some(ip => isIP(ip) === 4),
    aaaa: addresses.some(ip => isIP(ip) === 6),
    cname: aliases.length > 0,
    matchesServer: expectedIp && isIP(expectedIp) ? addresses.includes(expectedIp) : null,
  };
  // The transport verifies trust, host name and validity on every HTTPS request.
  const certificate = protocol !== "https:" ? "disabled" : response ? "issued" : addresses.length ? "failed" : "pending";
  return {
    checkedAt: Date.now(), dns, certificate, redirect, redirectFrom, redirectTo, redirectReady,
    hstsEnabled: response?.hasHsts ?? false,
    hstsReady: certificate === "issued" && !!addresses.length && dns.matchesServer !== false && redirectReady,
  };
}

export async function probe(url: string): Promise<ProbeSample> {
  assertPublicUrl(url);
  const start = performance.now();
  try {
    let response = await publicRequest(url, { method: "HEAD" });
    if (response.status === 405 || response.status === 501) response = await publicRequest(url);
    const { status } = response;
    return { at: Date.now(), ok: status >= 200 && status < 400, status, latencyMs: response.latencyMs };
  } catch {
    return { at: Date.now(), ok: false, status: null, latencyMs: Math.round(performance.now() - start) };
  }
}
