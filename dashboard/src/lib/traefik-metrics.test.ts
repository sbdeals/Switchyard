import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getHttpMetrics } from "./traefik-metrics";

vi.mock("server-only", () => ({}));
const request = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", request.mockReset());
  vi.stubEnv("TRAEFIK_METRICS_URL", "http://metrics.internal:8081/metrics?token=url-canary");
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  delete (globalThis as { __switchyardTraefikScraper?: unknown }).__switchyardTraefikScraper;
});

describe("Traefik scraper", () => {
  it("rejects redirects and suppresses both endpoint credentials and diagnostics", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    request.mockRejectedValue(new Error("response-canary"));
    expect(getHttpMetrics("app", 60).available).toBe(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(request).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ redirect: "error" }));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("canary");
  });

  it("counts exact Dokploy routes and excludes neighboring tenants with overlapping names", async () => {
    const services = [
      "app-service-42@file", "app-42-web@docker", "app-42-websecure@swarm",
      "other-app-42-web@docker", "app-other-service-42@file", "app-42-web-other@docker",
      "app-42-private@docker",
    ];
    let count = 0;
    request.mockImplementation(async () => {
      count++;
      return new Response(services.map(service =>
        `traefik_service_requests_total{code="200",service="${service}"} ${count}`).join("\n"));
    });
    getHttpMetrics("app", 60);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(getHttpMetrics("app", 60).points).toEqual([expect.objectContaining({ total: 3 })]);
    expect(getHttpMetrics("app", 60, new Set(["app-42-private@docker"])).points)
      .toEqual([expect.objectContaining({ total: 1 })]);
  });
});
