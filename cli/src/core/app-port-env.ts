import { dotenvAssignments, type DotenvAssignment } from "./dotenv.js";
import type { Application } from "./link.js";

// Keep this persisted marker compatible with dashboard/src/lib/app-port-env.ts.
const marker = (port: number) => `# Switchyard-provided PORT (managed:${port})`;

function managedAssignment(env: string, ports: DotenvAssignment[]) {
  if (ports.length !== 1) return undefined;
  const assignment = ports[0]!;
  const value = env.slice(assignment.valueStart, assignment.valueEnd);
  const port = Number(value);
  if (!/^[1-9]\d{0,4}$/.test(value) || port > 65535 ||
      env.slice(assignment.valueEnd, assignment.end).trim() !== marker(port)) return undefined;
  return { assignment, port };
}

/** The PORT that Switchyard provides, unless the user has set one. */
export function managedAppPort(env: string): number | undefined {
  return managedAssignment(env, dotenvAssignments(env, false).filter(({ key }) => key === "PORT"))?.port;
}

/** An explicit CLI edit transfers PORT ownership to the user. */
export function removeManagedAppPortMarker(env: string): string {
  const ports = dotenvAssignments(env, false).filter(({ key }) => key === "PORT");
  for (const assignment of ports.reverse()) {
    const suffix = env.slice(assignment.valueEnd, assignment.end);
    if (!/^# Switchyard-provided PORT \(managed:\d+\)$/.test(suffix.trim())) continue;
    env = env.slice(0, assignment.valueEnd)
      + suffix.replace(/# Switchyard-provided PORT \(managed:\d+\)/, "")
      + env.slice(assignment.end);
  }
  return env;
}

/**
 * Prepare PORT before Dokploy's upload endpoint queues its first deployment.
 * With `keep`, an app without an address keeps its variables.
 */
export function uploadPortEnvironment(input: Pick<Application, "env" | "domains">, dockerfilePort?: number, keep = false): string {
  const env = input.env ?? "";
  const ports = dotenvAssignments(env, false).filter(({ key }) => key === "PORT");
  const managed = managedAssignment(env, ports);
  if (ports.length && !managed) return removeManagedAppPortMarker(env);

  // Keep the existing primary URL authoritative, including after a failed env
  // save left an older managed value behind. Other domains retain their ports.
  const domains = (input.domains ?? []).filter(({ enabled, port }) =>
    enabled !== false && typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535);
  // Dokploy returns domains without an ORDER BY; the serial key records the
  // creation order. Keep the supplied order on versions without that key.
  if (domains.every(({ uniqueConfigKey: key }) => typeof key === "number" && key > 0)) {
    domains.sort((a, b) => a.uniqueConfigKey! - b.uniqueConfigKey!);
  }
  const routed = domains.find(({ host }) => /\.traefik\.me$|\.sslip\.io$/i.test(host.trim())) ?? domains[0];
  if (keep && !routed) return env;
  // Without a URL yet, a managed value is only a default. EXPOSE is better evidence.
  const port = routed?.port ?? dockerfilePort ?? managed?.port ?? 3000;
  if (managed) {
    if (managed.port === port) return env;
    const { assignment } = managed;
    return env.slice(0, assignment.valueStart) + port
      + env.slice(assignment.valueEnd, assignment.end).replace(marker(managed.port), marker(port))
      + env.slice(assignment.end);
  }

  const newline = env.match(/\r\n|\r|\n/)?.[0] ?? "\n";
  const hasEnding = /[\r\n]$/.test(env);
  return `${env}${env && !hasEnding ? newline : ""}PORT=${port} ${marker(port)}${hasEnding ? newline : ""}`;
}
