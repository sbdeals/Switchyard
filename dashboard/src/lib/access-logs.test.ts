import { describe, expect, it, vi } from "vitest";
import type { Service } from "./dokploy";
import { ACCESS_LOG_MAX_LINE, accessLogRoutes, filterAccessLogs, maskClientIp, parseAccessLogLine, selectAccessLogs } from "./access-logs";

const masked = vi.hoisted(() => [] as unknown[]);
vi.mock("./error-redaction", async (importOriginal) => {
  const original = await importOriginal<typeof import("./error-redaction")>();
  return {
    ...original,
    createErrorRedactor: (...args: Parameters<typeof original.createErrorRedactor>) => {
      const redact = original.createErrorRedactor(...args);
      return (text: unknown) => { masked.push(text); return redact(text); };
    },
  };
});

const timestamp = "2026-01-01T12:00:00.000Z";
const record = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  StartUTC: timestamp, RequestMethod: "GET", RequestPath: "/api/health", RequestHost: "app.example.test",
  DownstreamStatus: 200, Duration: 12_500_000, ClientHost: "192.0.2.55",
  RouterName: "test-app-router-42@file", ServiceName: "test-app-service-42@file", ...overrides,
});
const service = (overrides: Record<string, unknown> = {}) => ({
  kind: "application", appName: "test-app", domains: [{ host: "app.example.test", path: "/api", uniqueConfigKey: 42 }],
  ...overrides,
}) as Service;
const window = { since: Date.parse(timestamp) - 1_000, until: Date.parse(timestamp) + 1_000 };

describe("Traefik JSON access logs", () => {
  it("parses HTTP fields, converts nanoseconds and masks client IPs", () => {
    expect(parseAccessLogLine(record())?.entry).toEqual({ time: timestamp, method: "GET", path: "/api/health", status: 200, durationMs: 12.5, client: "192.0.2.0/24" });
    expect(maskClientIp("[2001:db8:1234::1]:1234")).toBe("IPv6 (masked)");
    expect(maskClientIp("::ffff:192.0.2.55")).toBe("IPv6 (masked)");
    expect(maskClientIp("192.0.2.99:456")).toBe("192.0.2.0/24");
    expect(maskClientIp("not-an-ip.example.test")).toBeNull();
    expect(maskClientIp("999.0.2.1")).toBeNull();
  });

  it("omits query strings, headers, userinfo and fragments and redacts known path secrets", () => {
    const log = record({ RequestPath: "/api/top%20secret?token=private-query#private-fragment", request_Authorization: "Bearer private-header", RequestAddr: "private-address" });
    const entries = selectAccessLogs([log], accessLogRoutes(service()), window, ["top secret"]).entries;
    expect(entries[0].path).toBe("/api/***");
    const json = JSON.stringify(entries);
    for (const secret of ["top secret", "private-query", "private-fragment", "private-header", "private-address", "192.0.2.55", "RouterName", "ServiceName"]) expect(json).not.toContain(secret);
    expect(parseAccessLogLine(record({ RequestPath: "https://username:password@app.example.test/api" }))).toBeNull();
    expect(parseAccessLogLine(record({ RequestPath: "//username:password@app.example.test/api" }))).toBeNull();
    expect(parseAccessLogLine(record({ RequestPath: "/api/deploy/private-webhook" }))?.entry.path).toBe("/api/deploy/***");
    expect(parseAccessLogLine(record({ RequestPath: "/api/top%20%1B[31msecret" }), ["top secret"])?.entry.path).toBe("/api/***");
  });

  it.each(["", "not JSON", "null", "[]", "{", "x".repeat(ACCESS_LOG_MAX_LINE + 1)])("ignores malformed or oversized records", (line) => {
    expect(parseAccessLogLine(line)).toBeNull();
  });

  it("redacts valid encoded secrets even when another path segment has a malformed escape", () => {
    expect(parseAccessLogLine(record({ RequestPath: "/api/top%2fsecret/%ZZ" }), ["top/secret"])?.entry.path).toBe("/api/***/%ZZ");
    expect(parseAccessLogLine(record({ RequestPath: "/api/%74op%20secret/%E0%A4" }), ["top secret"])?.entry.path).toBe("/api/***/[invalid encoding]");
  });

  it.each([{ StartUTC: "bad" }, { RequestMethod: "GET\nTOKEN=secret" }, { DownstreamStatus: 999 }, { DownstreamStatus: "200" }, { RequestPath: null }])("rejects invalid required fields: %s", (overrides) => {
    expect(parseAccessLogLine(record(overrides))).toBeNull();
  });

  it("allows missing duration without inventing timing", () => {
    expect(parseAccessLogLine(record({ Duration: undefined }))?.entry.durationMs).toBeNull();
    expect(parseAccessLogLine(record({ Duration: -4 }))?.entry.durationMs).toBeNull();
  });

  it("checks exact route ownership as well as host/path and the deployment interval", () => {
    const own = record();
    const records = [own,
      record({ RouterName: "other-app-router-42@file", ServiceName: "other-app-service-42@file" }),
      record({ RequestHost: "other.example.test" }),
      record({ RequestPath: "/private" }),
      record({ RouterName: "test-app-router-42@file", ServiceName: "other-app-service-42@file" }),
      record({ StartUTC: "2026-01-01T11:59:59.000Z" }),
      record({ StartUTC: "2026-01-01T12:00:01.000Z" }),
    ];
    const selected = selectAccessLogs(records, accessLogRoutes(service()), window);
    expect(selected.entries).toHaveLength(2); // inclusive start, exclusive end
    expect(selected.entries[0].time).toBe(timestamp);
    expect(selected.entries[1].time).toBe("2026-01-01T11:59:59.000Z");
    expect(selectAccessLogs([record({ ServiceName: undefined, DownstreamStatus: 301 })], accessLogRoutes(service()), window).entries).toHaveLength(1);
    expect(selectAccessLogs([record({ RouterName: undefined })], accessLogRoutes(service()), window).entries).toHaveLength(1);
    expect(selectAccessLogs([record({ RouterName: undefined, ServiceName: undefined })], accessLogRoutes(service()), window).entries).toEqual([]);
  });

  it("supports Compose Docker/Swarm providers and custom entrypoints without prefix matching", () => {
    const compose = service({ kind: "compose", composeType: "docker-compose", domains: [{ host: "app.example.test", uniqueConfigKey: 42, customEntrypoint: "custom" }] });
    const row = record({ RouterName: "test-app-42-custom@docker", ServiceName: "test-app-42-custom@docker" });
    expect(selectAccessLogs([row], accessLogRoutes(compose), window).entries).toHaveLength(1);
    expect(selectAccessLogs([row], accessLogRoutes({ ...compose, composeType: "stack" } as Service), window).entries).toEqual([]);
    expect(selectAccessLogs([record({ RouterName: "test-app-42-custom-injected@docker", ServiceName: undefined })], accessLogRoutes(compose), window).entries).toEqual([]);
  });

  it("fails closed without trusted domain keys, hosts or supported service metadata", () => {
    expect(accessLogRoutes(service({ domains: [{ host: "app.example.test" }] }))).toEqual([]);
    expect(accessLogRoutes(service({ kind: "database" }))).toEqual([]);
    expect(accessLogRoutes(service({ domains: [{ host: "user:secret@app.example.test", uniqueConfigKey: 1 }] }))).toEqual([]);
    expect(accessLogRoutes(service({ kind: "compose", composeType: "unknown" }))).toEqual([]);
  });

  it("masks only the requests it returns", () => {
    masked.length = 0;
    const lines = [
      record({ RequestPath: "/api/other-site", RequestHost: "other.example.test" }),
      record({ RequestPath: "/api/other-app", RouterName: "other-app-router-42@file", ServiceName: "other-app-service-42@file" }),
      record({ RequestPath: "/api/too-old", StartUTC: "2026-01-01T11:00:00.000Z" }),
      record({ RequestPath: "/api/returned" }),
    ];
    expect(selectAccessLogs(lines, accessLogRoutes(service()), window).entries.map((entry) => entry.path)).toEqual(["/api/returned"]);
    expect(masked).toEqual(["/api/returned"]);
  });

  it.each([["app.example.test", 60], ["other.example.test", 0]])("reads very long addresses without delay (%s)", (host, rows) => {
    const lines = Array.from({ length: 60 }, () => record({ RequestHost: host, RequestPath: `/api/:/@/${"abcdefgh".repeat(2_000)}` }));
    const started = performance.now();
    expect(selectAccessLogs(lines, accessLogRoutes(service()), window, ["submitted-secret"]).entries).toHaveLength(rows);
    // Less than 0.1 seconds on a quiet machine; the limit is for slow ones.
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("returns a bounded newest-first selection and reports omitted records", () => {
    const lines = Array.from({ length: 600 }, (_, index) => record({ StartUTC: new Date(Date.parse(timestamp) + index).toISOString() }));
    const selected = selectAccessLogs(lines, accessLogRoutes(service()), window);
    expect(selected.entries).toHaveLength(500);
    expect(selected.entries[0].time).toBe("2026-01-01T12:00:00.599Z");
    expect(selected.truncated).toBe(true);
  });

  it("filters safe rows by status class and case-insensitive search", () => {
    const entries = [200, 404, 503].map((status) => parseAccessLogLine(record({ DownstreamStatus: status }))!.entry);
    expect(filterAccessLogs(entries, "GET", "4xx").map((row) => row.status)).toEqual([404]);
    expect(filterAccessLogs(entries, "503", "all").map((row) => row.status)).toEqual([503]);
    expect(filterAccessLogs(entries, "missing", "all")).toEqual([]);
  });
});
