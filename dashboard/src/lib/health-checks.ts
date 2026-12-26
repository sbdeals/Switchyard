/** The port and address are always resolved from the owned application on the server. */
export interface HealthCheckConfig {
  path: string;
  intervalSec: number;
  timeoutMs: number;
  failureThreshold: number;
  policy: "alert" | "restart";
}

export const DEFAULT_HEALTH_CHECK: HealthCheckConfig = {
  path: "/health", intervalSec: 60, timeoutMs: 3000, failureThreshold: 3, policy: "alert",
};

export interface HealthSample {
  at: number;
  status: number | null;
  latencyMs: number;
  ok: boolean;
}

export interface HealthCheckView {
  config: HealthCheckConfig | null;
  port: number | null;
  last: HealthSample | null;
  failures: number;
  paused: boolean;
  restart: "requested" | "skipped" | null;
}

const integer = (n: unknown, min: number, max: number): n is number =>
  typeof n === "number" && Number.isInteger(n) && min <= n && n <= max;

export function parseHealthCheck(input: unknown): HealthCheckConfig | null {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.getPrototypeOf(input) !== Object.prototype ||
      Object.keys(input).some(key => !Object.hasOwn(DEFAULT_HEALTH_CHECK, key))) return null;
  const { path, intervalSec, timeoutMs, failureThreshold, policy } = input as Record<string, unknown>;
  // Origin-form paths only. Reject percent escapes, dot segments and ambiguous separators.
  if (typeof path !== "string" || !/^\/[a-zA-Z0-9_./~-]{0,255}$/.test(path) ||
      path.includes("//") || path.split("/").some(part => part === "." || part === "..") ||
      !integer(intervalSec, 15, 3600) || intervalSec % 15 !== 0 ||
      !integer(timeoutMs, 100, 10_000) || !integer(failureThreshold, 1, 20) ||
      (policy !== "alert" && policy !== "restart")) return null;
  return { path, intervalSec, timeoutMs, failureThreshold, policy };
}

/** Act once per outage. One successful probe rearms the threshold. */
export function evaluateHealthCheck(config: HealthCheckConfig, previousFailures: number, sample: HealthSample) {
  const failures = sample.ok ? 0 : previousFailures + 1;
  const alert = failures === config.failureThreshold;
  return { failures, alert, restart: alert && config.policy === "restart" };
}
