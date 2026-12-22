import type { AppDeployment } from "./dokploy";
import { stripAnsi, type ExportLogLine } from "./log-export";

export const DEPLOYMENT_RUNTIME_LINE_LIMIT = 2000;
export const DEPLOYMENT_RUNTIME_BYTE_LIMIT = 1024 * 1024;
export const DEPLOYMENT_RUNTIME_CONTAINER_LIMIT = 20;

export interface DeploymentRuntimeWindow {
  since: number;
  until: number | null;
  /** A later deployment's containers must not be attributed to this one. */
  containersUntil: number | null;
  live: boolean;
}

export type RuntimeSeverity = "error" | "warn" | "info" | "debug";
export interface DeploymentRuntimeLine extends ExportLogLine {
  severity: RuntimeSeverity;
}

export interface DeploymentRuntimeResult {
  lines: DeploymentRuntimeLine[];
  live: boolean;
  truncated: boolean;
  message: string | null;
  since: number | null;
  until: number | null;
}

function timestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function started(deployment: AppDeployment): number | null {
  return timestamp(deployment.startedAt) ?? timestamp(deployment.createdAt);
}

function earliest(values: (number | null)[]): number | null {
  const known = values.filter((value): value is number => value !== null);
  return known.length ? Math.min(...known) : null;
}

function hasFailed(deployment: AppDeployment): boolean {
  return ["error", "failed", "cancelled", "canceled"].includes(deployment.status);
}

/** Resolve time bounds from trusted deployment records, never browser timestamps. */
export function deploymentRuntimeWindow(
  deployments: readonly AppDeployment[],
  deploymentId: string,
): DeploymentRuntimeWindow | null {
  const selected = deployments.find((deployment) => deployment.deploymentId === deploymentId);
  if (!selected) return null;
  const since = started(selected);
  if (since === null) return null;
  const later = deployments.filter((deployment) => {
    const start = started(deployment);
    return deployment.deploymentId !== deploymentId && start !== null && start > since;
  });
  // After a failed attempt this deployment goes on running: later containers are its restarts.
  const nextAttempt = earliest(later.filter((deployment) => !hasFailed(deployment)).map(started));
  const nextSuccess = earliest(later.filter((deployment) =>
    ["done", "success", "successful"].includes(deployment.status),
  ).map(started));
  const failed = hasFailed(selected);
  const finished = timestamp(selected.finishedAt);
  const failedFinish = failed && finished !== null && finished >= since ? finished : null;
  const until = earliest([nextSuccess, failedFinish]);
  return {
    since,
    until,
    containersUntil: earliest([nextAttempt, failedFinish]),
    live: until === null && !failed,
  };
}

/** Docker creation time is checked before reading any task's log. */
export function containerInDeploymentWindow(created: string | number, window: DeploymentRuntimeWindow): boolean {
  const time = typeof created === "string" ? timestamp(created) : created;
  return time !== null && Number.isFinite(time) && time >= window.since &&
    (window.containersUntil === null || time < window.containersUntil);
}

/** Keep the newest bounded slice; missing Docker timestamps fail closed. */
export function scopeDeploymentRuntimeLines(
  lines: readonly ExportLogLine[],
  window: DeploymentRuntimeWindow,
): ExportLogLine[] {
  return lines.filter((line) => Number.isFinite(line.ts) && line.ts >= window.since &&
    (window.until === null || line.ts < window.until))
    .sort((a, b) => a.ts - b.ts)
    .slice(-DEPLOYMENT_RUNTIME_LINE_LIMIT);
}

/** Docker sends the oldest of the requested lines first. When they don't all fit,
 * look for the number of lines that does, so that the newest ones are kept. */
export async function readNewestLines<T extends { lines: ExportLogLine[]; truncated: boolean }>(
  read: (tail: number) => Promise<T>,
): Promise<T> {
  const first = await read(DEPLOYMENT_RUNTIME_LINE_LIMIT);
  if (!first.truncated) return first;
  let best = first;
  let fits = 0;
  let tooMany = DEPLOYMENT_RUNTIME_LINE_LIMIT;
  let tail = Math.floor(first.lines.length * 0.9);
  while (tail > fits && tail < tooMany) {
    const next = await read(tail);
    if (next.lines.length && (!next.truncated || best.truncated)) best = next;
    if (next.truncated) tooMany = tail;
    // Newer lines can be longer, or be left out because they are too new.
    else if (next.lines.length >= first.lines.length / 2) break;
    else fits = tail;
    tail = Math.floor((fits + tooMany) / 2);
  }
  return { ...best, truncated: true };
}

/** Recognize structured levels before prose; stderr alone is not an error. */
export function runtimeLogSeverity(text: string): RuntimeSeverity {
  const plain = stripAnsi(text);
  try {
    const record = JSON.parse(plain) as { level?: unknown; severity?: unknown };
    const level = record?.level ?? record?.severity;
    if (typeof level === "number") {
      if (level >= 50) return "error";
      if (level >= 40) return "warn";
      if (level < 30) return "debug";
      return "info";
    }
    if (typeof level === "string") {
      if (/^(error|fatal|critical|panic)$/i.test(level)) return "error";
      if (/^warn(?:ing)?$/i.test(level)) return "warn";
      if (/^(debug|trace)$/i.test(level)) return "debug";
      if (/^(info|notice)$/i.test(level)) return "info";
    }
  } catch { /* Unstructured application output is common. */ }
  if (/\b(?:error|fatal|critical|panic)\b/i.test(plain)) return "error";
  if (/\bwarn(?:ing)?\b/i.test(plain)) return "warn";
  if (/\b(?:debug|trace)\b/i.test(plain)) return "debug";
  return "info";
}

/** Discard an incomplete Docker frame when a bounded socket read was cut short. */
export function completeDockerLogFrames(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 8 || bytes[0] > 2 || bytes[1] !== 0 || bytes[2] !== 0 || bytes[3] !== 0) {
    // Raw TTY logs: omit the partial final line, including any partial secret.
    const newline = bytes.lastIndexOf(10);
    return bytes.subarray(0, newline < 0 ? 0 : newline + 1);
  }
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    if (bytes[offset] > 2 || bytes[offset + 1] !== 0 || bytes[offset + 2] !== 0 || bytes[offset + 3] !== 0) break;
    const length = new DataView(bytes.buffer, bytes.byteOffset + offset + 4, 4).getUint32(0);
    if (offset + 8 + length > bytes.length) break;
    offset += 8 + length;
  }
  return bytes.subarray(0, offset);
}
