import type { AppDomain, Service } from "./dokploy";
import { parseAutoDomainHost } from "./auto-domains";
import { NODE_ROLES, inferNodeRole } from "./canvas-node-roles";
import { isValidDomainHost } from "./domain-status";
import { parseServiceDescription } from "./service-notes";

/** Dokploy stores a bare host and route. Its port is the container's private port. */
export function publicDomainUrl({ host, https, path, localHttpPort, enabled }: AppDomain): string | null {
  if (enabled === false || typeof host !== "string" || !isValidDomainHost(host)) return null;
  const route = path || "/";
  // Reject scheme-relative and malformed routes before the URL parser normalizes them.
  if (typeof route !== "string" || !route.startsWith("/") || route.startsWith("//") ||
      /[\\?#\s]|%(?![a-f\d]{2})/i.test(route) || /[^\x20-\uFFFF]|\x7f/.test(route)) return null;

  const ipv6 = host.includes(":");
  try {
    const url = new URL(`${https ? "https" : "http"}://${ipv6 ? `[${host}]` : host}`);
    // The URL parser can reinterpret numeric-looking names as IPv4 literals.
    if (!ipv6 && url.hostname !== host.toLowerCase()) return null;
    if (localHttpPort !== undefined && !https && /\.localhost$/i.test(host)) {
      if (!Number.isInteger(localHttpPort) || localHttpPort < 1 || localHttpPort > 65535) return null;
      url.port = String(localHttpPort);
    }
    url.pathname = route;
    return url.href;
  } catch {
    return null;
  }
}

/** Keep HTTPS first. On loopback a desktop listener can supersede automatically
 * generated routes only when the viewer opened this dashboard locally. */
export function getServicePublicUrls(service: Service): string[] {
  if (service.kind === "database") return [];
  const secure: string[] = [];
  const plain: string[] = [];
  const desktop: string[] = [];
  const local: string[] = [];
  for (const domain of service.domains ?? []) {
    const url = publicDomainUrl(domain);
    if (!url) continue;
    const host = new URL(url).hostname;
    if (/(^|\.)localhost\.?$/.test(host) || /^127\.\d+\.\d+\.\d+$/.test(host) || host === "[::1]") {
      (domain.preferLocalHttp && domain.localHttpPort && !domain.https ? desktop : local).push(url);
    } else {
      (domain.https ? secure : plain).push(url);
    }
  }
  const publicUrls = [...secure, ...plain];
  if (!desktop.length) return [...new Set([...publicUrls, ...local])];
  const automatic = new Set(publicUrls.filter(url => parseAutoDomainHost(new URL(url).hostname, service.appName)));
  return [...new Set([...publicUrls.filter(url => !automatic.has(url)), ...desktop, ...automatic, ...local])];
}

/** Respect the owner's choice. The inferred dashboard role also covers sites and APIs. */
export function serviceRoleLabel(service: Service): string {
  const { role } = parseServiceDescription(service.description);
  if (role) return NODE_ROLES[role].label;
  const inferred = inferNodeRole(service);
  if (inferred === "dashboard") {
    const words = `${service.name} ${service.appName}`.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ");
    if (/\bdashboard\b/i.test(words)) return "Dashboard";
    if (/\bapi\b/i.test(words)) return "API";
    if (/\b(site|website|web|frontend)\b/i.test(words) ||
        (service.kind === "application" && service.buildType === "static")) return "Site";
    if (/\bapp\b/i.test(words)) return "App";
  }
  return NODE_ROLES[inferred]?.label ?? "Service";
}
