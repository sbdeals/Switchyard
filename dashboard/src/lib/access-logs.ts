import type { AppDomain, Service } from "./dokploy";
import { createErrorRedactor } from "./error-redaction";
import { parseAnsi } from "./ansi";

export const ACCESS_LOG_MAX_LINE = 64 * 1024;
export const ACCESS_LOG_MAX_ROWS = 500;
export const ACCESS_LOG_MAX_LINES = 10_000;

/** Only these fields may cross the network-log API boundary. */
export interface AccessLogEntry {
  time: string;
  method: string;
  path: string;
  status: number;
  durationMs: number | null;
  client: string | null;
}

interface ParsedAccessLog {
  /** Without the path: it still has to be masked with safePath. */
  entry: Omit<AccessLogEntry, "path">;
  host: string;
  rawPath: string;
  router: string;
  service: string;
}

export type AccessLogStatusClass = "all" | "1xx" | "2xx" | "3xx" | "4xx" | "5xx";

export function maskClientIp(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 128) return null;
  const ipv4 = value.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::\d+)?$/);
  if (ipv4 && ipv4.slice(1).every((octet) => Number(octet) <= 255)) {
    return `${ipv4[1]}.${ipv4[2]}.${ipv4[3]}.0/24`;
  }
  // Do not try to expand compressed IPv6 or retain IPv4 embedded in IPv6.
  if (/^\[?[\da-f:.]+\]?(?::\d+)?$/i.test(value) && value.includes(":")) return "IPv6 (masked)";
  return null;
}

function normalizedHost(value: unknown): string {
  if (typeof value !== "string" || value.length > 512 || /[\s/@?#\\]/.test(value)) return "";
  try { return new URL(`http://${value}`).hostname.toLowerCase().replace(/\.$/, ""); } catch { return ""; }
}

function requestPath(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 16_384) return null;
  // Traefik JSON uses a path, not a full URL. Reject other formats rather than
  // accidentally displaying a URL's userinfo or interpreting an injected host.
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  return value.split(/[?#]/, 1)[0];
}

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

function safePath(path: string, redact: (path: string) => string): string {
  // Decode before redaction so credentials hidden in percent escapes match.
  // TextDecoder marks broken escapes; an exception for each one is slow.
  const decoded = path.replace(/(?:%[\da-f]{2})+/gi, (encoded) => {
    const text = utf8.decode(Uint8Array.from(encoded.slice(1).split("%"), (byte) => parseInt(byte, 16)));
    return text.includes("\uFFFD") ? "[invalid encoding]" : text;
  });
  const printable = parseAnsi(decoded).text.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
  return redact(printable).slice(0, 2_048);
}

/** Parse JSON access logs; malformed, oversized and non-HTTP records are ignored. */
function readAccessLogLine(line: string): ParsedAccessLog | null {
  if (!line.trim() || line.length > ACCESS_LOG_MAX_LINE) return null;
  let record: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(line);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    record = value as Record<string, unknown>;
  } catch { return null; }
  const timestamp = record.StartUTC ?? record.StartLocal ?? record.time;
  const time = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
  const method = record.RequestMethod;
  const path = requestPath(record.RequestPath);
  const status = record.DownstreamStatus;
  if (!Number.isFinite(time) || typeof method !== "string" || !/^[A-Z]{1,16}$/.test(method)
    || path === null || typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) return null;
  const duration = record.Duration;
  return {
    entry: {
      time: new Date(time).toISOString(), method, status,
      // Traefik Duration is nanoseconds, including response-body transfer.
      durationMs: typeof duration === "number" && Number.isFinite(duration) && duration >= 0 ? duration / 1_000_000 : null,
      client: maskClientIp(record.ClientHost ?? record.ClientAddr),
    },
    host: normalizedHost(record.RequestHost),
    rawPath: path,
    router: typeof record.RouterName === "string" ? record.RouterName : "",
    service: typeof record.ServiceName === "string" ? record.ServiceName : "",
  };
}

export function parseAccessLogLine(line: string, secrets: readonly string[] = []): { entry: AccessLogEntry } | null {
  const log = readAccessLogLine(line);
  return log && { entry: { ...log.entry, path: safePath(log.rawPath, createErrorRedactor(secrets, "/")) } };
}

export interface AccessLogRoute {
  host: string;
  path: string;
  routers: readonly string[];
  services: readonly string[];
}

/** Derive exact Dokploy-generated identities, never a host-only allowlist. */
export function accessLogRoutes(service: Service): AccessLogRoute[] {
  if (service.kind === "database" || !/^[a-zA-Z\d_-]+$/.test(service.appName)) return [];
  return service.domains.flatMap((domain: AppDomain) => {
    const host = normalizedHost(domain.host);
    const key = domain.uniqueConfigKey;
    if (!host || !Number.isSafeInteger(key) || (key as number) < 0) return [];
    const path = domain.path || "/";
    if (!path.startsWith("/")) return [];
    if (service.kind === "application") {
      return [{ host, path, routers: [
        `${service.appName}-router-${key}@file`, `${service.appName}-router-websecure-${key}@file`,
      ], services: [`${service.appName}-service-${key}@file`] }];
    }
    const entrypoints = domain.customEntrypoint ? [domain.customEntrypoint] : ["web", "websecure"];
    const provider = service.composeType === "docker-compose" ? "docker" : service.composeType === "stack" ? "swarm" : null;
    if (!provider || entrypoints.some((entrypoint) => !/^[a-zA-Z\d_-]+$/.test(entrypoint))) return [];
    const names = entrypoints.map((entrypoint) => `${service.appName}-${key}-${entrypoint}@${provider}`);
    return [{ host, path, routers: names, services: names }];
  });
}

function matchesRoute(log: ParsedAccessLog, routes: readonly AccessLogRoute[]): boolean {
  return routes.some((route) => route.host === log.host && log.rawPath.startsWith(route.path)
    // ServiceName can be absent on redirects. Router identity still scopes the
    // request; if both are present they must both belong to the same domain.
    && (log.router ? route.routers.includes(log.router) : route.services.includes(log.service))
    && (!log.service || route.services.includes(log.service)));
}

export function selectAccessLogs(
  lines: readonly string[],
  routes: readonly AccessLogRoute[],
  window: { since: number; until: number | null },
  secrets: readonly string[] = [],
): { entries: AccessLogEntry[]; truncated: boolean } {
  const entries: AccessLogEntry[] = [];
  const redact = createErrorRedactor(secrets, "/");
  const bounded = lines.slice(-ACCESS_LOG_MAX_LINES);
  let truncated = lines.length > ACCESS_LOG_MAX_LINES;
  for (let index = bounded.length - 1; index >= 0; index--) {
    const log = readAccessLogLine(bounded[index]);
    if (!log || !matchesRoute(log, routes)) continue;
    const time = Date.parse(log.entry.time);
    if (time < window.since || (window.until !== null && time >= window.until)) continue;
    if (entries.length === ACCESS_LOG_MAX_ROWS) { truncated = true; break; }
    // Mask last, so only the rows that are returned take time.
    entries.push({ ...log.entry, path: safePath(log.rawPath, redact) });
  }
  // Buffered requests can be written out of order; order the bounded result.
  entries.sort((a, b) => b.time.localeCompare(a.time));
  return { entries, truncated };
}

export function filterAccessLogs(entries: readonly AccessLogEntry[], search: string, status: AccessLogStatusClass): AccessLogEntry[] {
  const query = search.trim().toLowerCase();
  return entries.filter((entry) => (status === "all" || Math.floor(entry.status / 100) === Number(status[0]))
    && (!query || `${entry.method} ${entry.path} ${entry.status} ${entry.client ?? ""}`.toLowerCase().includes(query)));
}

export interface DeploymentNetworkLogResult {
  state: "ready" | "disabled" | "unavailable" | "unsupported";
  entries: AccessLogEntry[];
  truncated: boolean;
  since: string | null;
  until: string | null;
  live: boolean;
  message?: string;
}
