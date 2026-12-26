import "server-only";

import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { Service } from "./dokploy";
import { accessLogRoutes, selectAccessLogs, type DeploymentNetworkLogResult } from "./access-logs";
import { deploymentRuntimeWindow } from "./deployment-runtime-logs";
import { serviceLogSecrets } from "./deployment-log-secrets";

export const ACCESS_LOG_MOUNT = "/var/log/switchyard-traefik-access/access.log";
export const LEGACY_ACCESS_LOG_MOUNT = "/var/log/switchyard-traefik/access.log";
export const ACCESS_LOG_MAX_BYTES = 2 * 1024 * 1024;

/** Only known operator-mounted files: an env typo must not allow arbitrary reads. */
async function openAccessLog() {
  const configured = process.env.SWITCHYARD_NETWORK_LOGS_PATH;
  if (configured && configured !== ACCESS_LOG_MOUNT && configured !== LEGACY_ACCESS_LOG_MOUNT) {
    throw new Error("Unsupported HTTP access log mount.");
  }
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  try {
    // Access logs are runtime mounts. Never trace a build host's logs into standalone output.
    return await open(/* turbopackIgnore: true */ configured || ACCESS_LOG_MOUNT, flags);
  } catch (error) {
    // Preserve older installs only when the new mount is absent. Permission,
    // symlink and explicit-path errors must fail closed rather than use stale logs.
    if (configured || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return open(LEGACY_ACCESS_LOG_MOUNT, flags);
  }
}

/** No request-selected path and no shell/SSH. Null when the file was replaced. */
async function readAccessLogTail(): Promise<{ lines: string[]; truncated: boolean } | null> {
  const file = await openAccessLog();
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("Access log is not a regular file.");
    // A single mounted file stays the old one when another takes its place.
    if (stat.nlink === 0) return null;
    const length = Math.min(stat.size, ACCESS_LOG_MAX_BYTES);
    const start = Math.max(0, stat.size - length);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, start);
    let text = buffer.subarray(0, bytesRead).toString("utf8");
    // Drop partial first/last records. Re-opening on each poll follows rotation.
    if (start > 0) text = text.slice(text.indexOf("\n") + 1);
    text = text.slice(0, text.lastIndexOf("\n") + 1);
    return { lines: text.split("\n"), truncated: start > 0 };
  } finally {
    await file.close();
  }
}

/** The route must authorize the full service/deployment pair before calling. */
export async function readDeploymentNetworkLogs(service: Service, deploymentId: string): Promise<DeploymentNetworkLogResult> {
  const window = deploymentRuntimeWindow(service.deployments ?? [], deploymentId);
  const empty = {
    entries: [], truncated: false, since: window ? new Date(window.since).toISOString() : null,
    until: window?.until == null ? null : new Date(window.until).toISOString(), live: window?.live ?? false,
  };
  if (!window) return { ...empty, state: "unavailable", message: "Deployment timing is unavailable, so HTTP requests cannot be scoped safely." };
  const deployment = service.deployments?.find((candidate) => candidate.deploymentId === deploymentId);
  if (deployment && ["error", "failed", "cancelled", "canceled"].includes(deployment.status) && window.until === null) {
    return { ...empty, state: "unavailable", message: "This failed deployment has no reliable end time, so HTTP requests cannot be scoped safely." };
  }
  if (service.serverId !== null) return { ...empty, state: "unsupported", message: "HTTP logs require a verified local Dokploy service. Remote or unknown servers are not read through the local log mount." };
  const routes = accessLogRoutes(service);
  if (!routes.length) return { ...empty, state: "unsupported", message: "No supported Dokploy HTTP routes are available for this service. Configure a domain in Dokploy; custom Traefik routes cannot be attributed safely." };
  if (process.env.SWITCHYARD_NETWORK_LOGS !== "1") return { ...empty, state: "disabled", message: "HTTP request logging has not been connected to this dashboard." };
  let tail;
  try { tail = await readAccessLogTail(); } catch {
    return { ...empty, state: "unavailable", message: "The read-only HTTP access log is unavailable. Check the host configuration, file permissions and JSON log format." };
  }
  if (!tail) return { ...empty, state: "unavailable", message: "Your server started a new request log, but Switchyard still reads the old one. Run switchyard up on the server to connect the new one." };
  const selected = selectAccessLogs(tail.lines, routes, window, serviceLogSecrets(service));
  return { ...empty, ...selected, state: "ready", truncated: tail.truncated || selected.truncated };
}
