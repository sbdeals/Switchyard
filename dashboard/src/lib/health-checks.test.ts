import { describe, expect, it } from "vitest";
import { DEFAULT_HEALTH_CHECK, evaluateHealthCheck, parseHealthCheck } from "./health-checks";

describe("liveness policy", () => {
  it("accepts only bounded, plain origin paths and complete numeric policies", () => {
    for (const path of ["/", "/v1/ready.json", "/_health/live-2"]) {
      const config = { ...DEFAULT_HEALTH_CHECK, path };
      expect(parseHealthCheck(config)).toEqual(config);
    }
    for (const path of ["", "https://app", "//evil", "/\\evil", "/..", "/x/../y", "/%2f%2f",
      "/?url=http://evil", "/#a", "/foo\r\nHost: evil", "/" + "a".repeat(256)]) {
      expect(parseHealthCheck({ ...DEFAULT_HEALTH_CHECK, path })).toBeNull();
    }
    for (const patch of [{ timeoutMs: NaN }, { timeoutMs: 10_001 }, { intervalSec: 0 }, { intervalSec: 45.1 },
      { failureThreshold: "2" }, { policy: "deploy" }, { host: "localhost" }, { port: 456 }]) {
      expect(parseHealthCheck({ ...DEFAULT_HEALTH_CHECK, ...patch })).toBeNull();
    }
  });

  it("fires at the threshold, rearms after success and only restarts with explicit opt-in", () => {
    const failure = { ok: false, latencyMs: 50, status: 503, at: 0 };
    const config = { ...DEFAULT_HEALTH_CHECK, policy: "restart" as const };
    expect(evaluateHealthCheck(DEFAULT_HEALTH_CHECK, 2, failure)).toEqual({ failures: 3, alert: true, restart: false });
    expect(evaluateHealthCheck(config, 2, failure)).toEqual({ failures: 3, alert: true, restart: true });
    expect(evaluateHealthCheck(config, 3, failure)).toEqual({ failures: 4, alert: false, restart: false });
    expect(evaluateHealthCheck(config, 4, { ...failure, ok: true, status: 204 })).toEqual({
      failures: 0, alert: false, restart: false,
    });
  });
});
