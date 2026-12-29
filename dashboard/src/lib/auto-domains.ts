/** Public, credential-free data used by the networking notice. */
export interface AutoDomainChange {
  serviceType: "application" | "compose";
  serviceId: string;
  serviceName?: string;
  domainId: string;
  host: string;
  newHost: string;
  oldIp: string;
}

export interface AutoDomainStatus {
  currentIp: string | null;
  dokployIp: string | null;
  dokployIpStale: boolean;
  embeddedIps: string[];
  staleCount: number;
  domains: AutoDomainChange[];
}

export interface ParsedAutoDomain {
  ip: string;
  ipStart: number;
  ipEnd: number;
  separator: "-" | ".";
}

/** Dokploy appends "-<hex>-<IP>" after 40 characters. Trim at the same
 * boundary so a split name cannot leave a second dash before the token. */
export function autoDomainPrefix(appName: string): string {
  return appName.slice(0, 40).replace(/-+$/, "") || "app";
}

/** Canonical IPv4 only: reject DNS names, shorthand, padded octets and injection. */
export function isHostIpv4(value: string): boolean {
  const parts = value.split(".");
  return parts.length === 4 && parts.every((part) =>
    /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255,
  ) && parts[0] !== "0" && parts[0] !== "127" && Number(parts[0]) < 224;
}

/** True for an IPv4 address that only leads somewhere inside a home, a company or a provider's network. */
export function isPrivateIpv4(value: string): boolean {
  const [a, b] = value.split(".").map(Number);
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 169 && b === 254) ||
    (a === 172 && b! >= 16 && b! <= 31) || (a === 100 && b! >= 64 && b! <= 127);
}

/**
 * A wildcard suffix alone is NOT evidence of an auto URL. Require the generated
 * name + hex token, or the exact stored appName for Switchyard's older dotted
 * fallback. In particular, a custom `shop.1.2.3.4.sslip.io` is not auto-generated.
 */
export function parseAutoDomainHost(host: string, appName?: string): ParsedAutoDomain | null {
  if (typeof host !== "string" || host.length > 253 || host !== host.trim()) return null;
  const suffix = /\.(sslip\.io|traefik\.me)$/i.exec(host);
  if (!suffix) return null;
  const stem = host.slice(0, suffix.index);
  const dashed = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?-[a-f0-9]{4,32})-((?:\d{1,3}-){3}\d{1,3})$/i.exec(stem);
  const dotted = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\.((?:\d{1,3}\.){3}\d{1,3})$/i.exec(stem);
  const match = dashed ?? dotted;
  if (!match) return null;
  if (!dashed && !/-[a-f0-9]{4,32}$/i.test(match[1]!) &&
      (suffix[1]!.toLowerCase() !== "sslip.io" || !appName || match[1]!.toLowerCase() !== appName.toLowerCase())) return null;
  const separator = dashed ? "-" : ".";
  const ip = match[2]!.split(separator).join(".");
  if (!isHostIpv4(ip)) return null;
  // Individual DNS labels must remain valid, including the whole dashed host.
  if (host.split(".").some((label) => label.length > 63)) return null;
  return { ip, ipStart: match[1]!.length + 1, ipEnd: stem.length, separator };
}

/**
 * Replace only the embedded IP; all other hostname bytes remain unchanged.
 * A private address never replaces a public one: behind a router, the server
 * itself only knows its private address, and Dokploy knows the public one.
 */
export function replaceAutoDomainIp(host: string, currentIp: string, appName?: string): string | null {
  const parsed = parseAutoDomainHost(host, appName);
  if (!parsed || !isHostIpv4(currentIp)) return null;
  if (isPrivateIpv4(currentIp) && !isPrivateIpv4(parsed.ip)) return host;
  const replacement = currentIp.split(".").join(parsed.separator);
  const next = host.slice(0, parsed.ipStart) + replacement + host.slice(parsed.ipEnd);
  return next.split(".").every((label) => label.length <= 63) ? next : null;
}
