import { isIP } from "node:net";
import { stripVTControlCharacters } from "node:util";

import { dotenvAssignments } from "./dotenv.js";
import { DokployAuthError } from "./dokploy-api.js";

interface DeployApi {
  request<T>(path: string, init?: { method?: "GET" | "POST"; body?: unknown }): Promise<T>;
}

export interface DeployDomain {
  host: string;
  https?: boolean;
  path?: string | null;
}

/** Match the dashboard's env PORT precedence without changing user variables. */
function deploymentPort(env: string): number {
  const assignments = dotenvAssignments(env, false).filter(({ key }) => key === "PORT");
  const assignment = assignments.at(-1);
  let value = assignment ? env.slice(assignment.valueStart, assignment.valueEnd) : "";
  if (/^(["'`]).*\1$/.test(value)) value = value.slice(1, -1);
  const port = Number(value.trim());
  return /^\d+$/.test(value.trim()) && Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 3000;
}

function usableGeneratedHost(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const host = value.trim().toLowerCase();
  if (host.length > 253 || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) ||
      !host.includes(".") || host.includes("..") ||
      host.split(".").some((label) => label.length > 63 || label.startsWith("-") || label.endsWith("-")) ||
      /\.(127(?:\.\d+){3}|0\.0\.0\.0|localhost)\./i.test(host)) return undefined;
  return host;
}

/** Existing domains are authoritative; this only attaches the first public URL. */
export async function ensureDeployDomain(
  client: DeployApi,
  application: { applicationId: string; name: string; appName?: string; domains?: DeployDomain[] },
  env: string,
  hostIp?: string,
): Promise<DeployDomain | undefined> {
  if (application.domains?.length) return undefined;
  const appName = application.appName || application.name;
  let host: string | undefined;
  try {
    const value = await client.request<unknown>("domain.generateDomain", { method: "POST", body: { appName } });
    const candidate = typeof value === "string" ? value : value && typeof value === "object"
      ? (value as { domain?: unknown; host?: unknown }).domain ?? (value as { host?: unknown }).host : undefined;
    host = usableGeneratedHost(candidate);
  } catch (error) {
    if (error instanceof DokployAuthError) throw error;
    // Older Dokploy versions can lack the generator; use the configured host IP.
  }
  let certificateType: "none" | "letsencrypt" = "none";
  if (!host && hostIp && isIP(hostIp) === 4 && !/^(?:127\.|0\.0\.0\.0$)/.test(hostIp)) {
    const slug = appName.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63).replace(/-+$/g, "") || "app";
    host = `${slug}.${hostIp}.sslip.io`;
    certificateType = "letsencrypt";
  }
  if (!host) return undefined;
  await client.request("domain.create", {
    method: "POST",
    body: { applicationId: application.applicationId, host, port: deploymentPort(env), https: true, certificateType },
  });
  return { host, https: true };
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
  return matched;
}

/** readLogs returns a cumulative tail: emit new complete lines once, including after tail rotation. */
export function createDeploymentLogStream(log: (message: string) => void) {
  let previous = "";
  let pending = "";
  return {
    append(value: string): void {
      const next = stripVTControlCharacters(value).replace(/\r\n?/g, "\n");
      if (!next || next === previous) return;
      // A temporarily stale shorter response must not replay earlier output.
      if (previous.startsWith(next)) return;
      const overlap = next.startsWith(previous) ? previous.length : overlappingPrefix(previous, next);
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
