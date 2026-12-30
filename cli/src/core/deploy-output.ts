import { isIP } from "node:net";
import { stripVTControlCharacters } from "node:util";

import { autoDomainPrefix, replaceAutoDomainIp } from "../../../dashboard/src/lib/auto-domains.js";
import { createTextRedactor } from "../../../dashboard/src/lib/error-redaction.js";
import { storedLogSecrets, type StoredVariables } from "../../../dashboard/src/lib/log-secret-policy.js";
import { randomServiceName } from "../../../dashboard/src/lib/names.js";
import { dotenvAssignments } from "./dotenv.js";
import { DokployAuthError } from "./dokploy-api.js";

interface DeployApi {
  request<T>(path: string, init?: { method?: "GET" | "POST"; body?: unknown }): Promise<T>;
}

export interface DeployDomain {
  enabled?: boolean | null;
  host: string;
  https?: boolean;
  path?: string | null;
}

export function publicDomainUrl(domain: DeployDomain): string | undefined {
  // Paths describe routing rules. Never interpret a path as an authority or
  // include query strings, fragments, credentials or terminal controls in a URL.
  if (typeof domain.host !== "string" || !domain.host || /[\s\p{Cc}@/?#\\]/u.test(domain.host)) return undefined;
  if (domain.path != null && typeof domain.path !== "string") return undefined;
  const path = (domain.path ?? "").split(/[?#]/, 1)[0] ?? "";
  try {
    const url = new URL(`${domain.https ? "https" : "http"}://${domain.host}`);
    url.pathname = path;
    return url.origin + (path ? url.pathname : "");
  } catch {
    return undefined;
  }
}

function parseVariables(block: string) {
  return dotenvAssignments(block, false).map(({ key, valueStart, valueEnd }) => {
    const raw = block.slice(valueStart, valueEnd);
    let value = raw.replace(/^(["'`])([\s\S]*)\1$/, "$2");
    if (raw.startsWith('"')) value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
    return { key, value };
  });
}

/** Match the dashboard's env PORT precedence without changing user variables. */
function deploymentPort(env: string, fallback = 3000): number {
  const value = parseVariables(env).filter(({ key }) => key === "PORT").at(-1)?.value.trim() ?? "";
  const port = Number(value);
  return /^\d+$/.test(value) && Number.isInteger(port) && port >= 1 && port <= 65535 ? port : fallback;
}

function usableGeneratedHost(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const host = value.trim().toLowerCase();
  if (host.length > 253 || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) ||
      !host.includes(".") || host.includes("..") ||
      host.split(".").some((label) => label.length > 63 || label.startsWith("-") || label.endsWith("-")) ||
      /(?:^|\.)(127(?:\.\d+){3}|0\.0\.0\.0|localhost)(?:\.|$)/i.test(host) ||
      /-(?:127(?:-\d+){3}|0-0-0-0)\./.test(host)) return undefined;
  return host;
}

/** Traefik routes a bare hostname to the container port. Only the browser uses the proxy port. */
export async function attachLocalDomain(
  client: DeployApi, app: { applicationId: string; name: string }, env: string, imagePort?: number,
): Promise<DeployDomain> {
  const slug = app.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").slice(0, 45).replace(/^-+|-+$/g, "") || "app";
  const host = `${randomServiceName(slug)}.localhost`;
  await client.request("domain.create", {
    method: "POST",
    body: { applicationId: app.applicationId, host, port: deploymentPort(env, imagePort), https: false, certificateType: "none" },
  });
  return { host, https: false };
}

/** Existing domains are authoritative; this only attaches the first public URL. */
export async function ensureDeployDomain(
  client: DeployApi,
  application: { applicationId: string; name: string; appName?: string; domains?: DeployDomain[] },
  env: string,
  hostIp?: string,
  dockerfilePort?: number,
): Promise<DeployDomain | undefined> {
  if (application.domains?.length) return undefined;
  const appName = application.appName || application.name;
  let host: string | undefined;
  try {
    const value = await client.request<unknown>("domain.generateDomain", {
      method: "POST", body: { appName: autoDomainPrefix(appName) },
    });
    const candidate = typeof value === "string" ? value : value && typeof value === "object"
      ? (value as { domain?: unknown; host?: unknown }).domain ?? (value as { host?: unknown }).host : undefined;
    // Dokploy can still remember an old address, or know only this machine's own.
    // Like the dashboard, prefer the one `switchyard up` found, unless only that one is private.
    host = usableGeneratedHost(hostIp && typeof candidate === "string"
      ? replaceAutoDomainIp(candidate.trim(), hostIp, appName) : candidate);
  } catch (error) {
    if (error instanceof DokployAuthError && error.reason !== "unreachable") throw error;
    // Older Dokploy versions can lack the generator; use the configured host IP.
  }
  if (!host && hostIp && isIP(hostIp) === 4 && !/^(?:127\.|0\.0\.0\.0$)/.test(hostIp)) {
    const slug = appName.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63).replace(/-+$/g, "") || "app";
    host = `${slug}.${hostIp}.sslip.io`;
  }
  if (!host) return undefined;
  // Same rule as the dashboard: no certificate can be issued for traefik.me names.
  const certificateType = /\.traefik\.me$/i.test(host) ? "none" : "letsencrypt";
  await client.request("domain.create", {
    method: "POST",
    body: { applicationId: application.applicationId, host, port: deploymentPort(env, dockerfilePort), https: true, certificateType },
  });
  return { host, https: true };
}

function plainLog(text: string): string {
  return stripVTControlCharacters(text).replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
}

export function deployLogRedactor(app: StoredVariables) {
  // Normalize even short build secrets exactly like the output before matching.
  const secrets = storedLogSecrets(app, (block) =>
    parseVariables(block).map(({ key, value }) => [key, plainLog(value)] as const));
  const redact = createTextRedactor(secrets, "[redacted]");
  return (line: string) => line.length > 16_384 ? "[Long build output line omitted]" : redact(plainLog(line));
}

/** Length of the new tail's prefix already printed at the end of the old tail. */
function overlappingPrefix(previous: string, next: string): number {
  const prefix = new Uint32Array(next.length);
  let matched = 0;
  for (let i = 1; i < next.length; i++) {
    while (matched && next[i] !== next[matched]) matched = prefix[matched - 1]!;
    if (next[i] === next[matched]) matched++;
    prefix[i] = matched;
  }
  matched = 0;
  for (let i = 0; i < previous.length; i++) {
    while (matched && (matched === next.length || previous[i] !== next[matched])) matched = prefix[matched - 1]!;
    if (previous[i] === next[matched]) matched++;
  }
  // tail -n begins at a line boundary. A coincidental suffix of the last
  // line (e.g. "stage one\n" followed by "one\n") is a distinct log line.
  while (matched && matched < previous.length && previous[previous.length - matched - 1] !== "\n") {
    matched = prefix[matched - 1]!;
  }
  return matched;
}

/** readLogs returns a cumulative tail: emit new complete lines once, including after tail rotation. */
export function createDeploymentLogStream(log: (message: string) => void) {
  let previous = "";
  let pending = "";
  return {
    append(value: string): void {
      const next = plainLog(value);
      if (!next || next === previous) return;
      // A temporarily stale shorter response must not replay earlier output.
      if (previous.startsWith(next)) return;
      const overlap = next.startsWith(previous) ? previous.length : overlappingPrefix(previous, next);
      if (!overlap && pending) {
        log(pending);
        pending = "";
      }
      pending += next.slice(overlap);
      previous = next;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) log(line);
    },
    flush(): void {
      if (pending) log(pending);
      pending = "";
    },
  };
}
