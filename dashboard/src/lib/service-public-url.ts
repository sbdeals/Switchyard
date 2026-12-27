import type { AppDomain, Service } from "./dokploy";
import { NODE_ROLES, inferNodeRole } from "./canvas-node-roles";
import { isValidDomainHost } from "./domain-status";
import { parseServiceDescription } from "./service-notes";

/** Dokploy stores a bare host and route. Its port is the container's private port. */
export function publicDomainUrl({ host, https, path, localHttpPort }: AppDomain): string | null {
  if (typeof host !== "string" || !isValidDomainHost(host)) return null;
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

/** Auto URLs arrive as regular domains. Keep their configured order within each protocol. */
export function getServicePublicUrls(service: Service): string[] {
  if (service.kind === "database") return [];
  const local = new Set<string>();
  const secure = new Set<string>();
  const plain = new Set<string>();
  for (const domain of service.domains ?? []) {
    const url = publicDomainUrl(domain);
    if (url) (domain.https ? secure : domain.localHttpPort && /\.localhost$/i.test(domain.host) ? local : plain).add(url);
  }
  return [...local, ...secure, ...plain];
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
