import { afterEach, beforeEach, expect, it, vi } from "vitest";

/** The router counts, and the store keeps what it is given, like the real ones. */
const lab = vi.hoisted(() => ({
  counters: {} as Record<string, Record<string, number>>, times: {} as Record<string, { code: string; seconds: number }[]>, router: true,
  store: null as Map<string, { service: string; ts: number; sums: object }> | null, storeWorks: true, warned: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("./docker", () => ({
  readTraefikMetrics: async () => {
    if (!lab.router) throw new Error("the router isn't running");
    return Object.entries(lab.counters).flatMap(([service, codes]) => [
      ...Object.entries(codes).filter(([code]) => /^\d/.test(code)).map(([code, n]) => `traefik_service_requests_total{code="${code}",method="GET",protocol="http",service="${service}"} ${n}`),
      `traefik_service_responses_bytes_total{code="200",method="GET",protocol="http",service="${service}"} ${codes.out ?? 0}`,
      `traefik_service_requests_bytes_total{code="200",method="GET",protocol="http",service="${service}"} ${codes.in ?? 0}`,
      ...Object.keys(codes).filter((code) => /^\d/.test(code)).flatMap((code) => {
        const times = lab.times[service].filter((one) => one.code === code).map(({ seconds }) => seconds);
        return [
          `traefik_service_request_duration_seconds_sum{code="${code}",method="GET",protocol="http",service="${service}"} ${times.reduce((sum, seconds) => sum + seconds, 0)}`,
          ...["0.1", "0.3", "1.2", "5", "+Inf"].map((le) =>
            `traefik_service_request_duration_seconds_bucket{code="${code}",method="GET",protocol="http",service="${service}",le="${le}"} ${times.filter((seconds) => seconds <= (le === "+Inf" ? Infinity : Number(le))).length}`),
        ];
      }),
    ]).join("\n");
  },
}));
vi.mock("./store", () => ({
  TRAFFIC_KEPT_MS: 24 * 3600_000,
  storeEnabled: () => lab.store !== null,
  readTraffic: async (since: number) => (lab.storeWorks ? structuredClone([...lab.store!.values()]).filter(({ ts }) => ts >= since) : null),
  writeTraffic: async (rows: { service: string; ts: number; sums: object }[]) => {
    if (lab.storeWorks) for (const row of structuredClone(rows)) lab.store!.set(`${row.service} ${row.ts}`, row);
    return lab.storeWorks;
  },
}));
vi.mock("./watch/memory", () => ({ watch: () => ({ apps: new Map([["shop", { service: { appName: "shop-x1", kind: "application", domains: [{ host: "shop.localhost", https: false, path: "/" }] } }]]) }) }));
vi.mock("./gateway/workspace", () => ({ domainsOf: ({ domains }: { domains: object[] }) => domains }));

import { getHttpMetrics, startTraffic, trafficSince } from "./traefik-metrics";
import { rememberVisit } from "./watch/own-visits";

const SHOP = "shop-x1-service-1@file";
const visit = (n: number, { code = "200", bytes = 1000, seconds = 0.05, service = SHOP } = {}) => {
  const codes = (lab.counters[service] ??= {});
  codes[code] = (codes[code] ?? 0) + n;
  codes.out = (codes.out ?? 0) + n * bytes;
  (lab.times[service] ??= []).push(...Array.from({ length: n }, () => ({ code, seconds })));
};
const pass = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);
const restart = async () => {
  vi.clearAllTimers();
  delete (globalThis as Record<string, unknown>).__switchyardTraffic;
  startTraffic();
  await pass(0);
};
const total = (range = 1440, app = "shop-x1") => getHttpMetrics(app, range).points.reduce((sum, { total }) => sum + (total ?? 0), 0);

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 26, 8) });
  vi.spyOn(console, "warn").mockImplementation(lab.warned);
  Object.assign(lab, { counters: {}, times: {}, router: true, store: null, storeWorks: true });
  lab.warned.mockClear();
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

it("starts with the server, not with the first look at a chart", async () => {
  await restart();
  visit(3);
  await pass(20);
  expect(total()).toBe(3);
});

it("counts the very first requests of a new app, but not what the router counted before", async () => {
  visit(500, { service: "old-x2-service-1@file" });
  await restart();
  await pass(20);
  visit(2);
  await pass(20);
  expect(total()).toBe(2);
  expect(total(1440, "old-x2")).toBe(0);
});

it("adds up kinds of answers, data and how long they took", async () => {
  await restart();
  visit(18, { bytes: 2000, seconds: 0.05 });
  visit(1, { code: "404", bytes: 100, seconds: 0.05 });
  visit(1, { code: "500", bytes: 0, seconds: 1 });
  await pass(20);
  await pass(60);
  visit(60, { bytes: 0, seconds: 0.003 });
  await pass(20);
  const { points, whole } = getHttpMetrics("shop-x1", 15);
  // Nineteen of twenty took 50 ms and one a second.
  expect(points.at(-2)).toMatchObject({ c2xx: 18, c3xx: 0, c4xx: 1, c5xx: 1, total: 20, egress: 36_100, within: 100 });
  expect(points.at(-2)!.ms).toBeCloseTo(97.5);
  expect(points.at(-1)).toMatchObject({ total: 60, within: 100 });
  expect(points.at(-1)!.ms).toBeCloseTo(3);
  // The average of all isn't the average of the averages.
  expect(whole).toMatchObject({ total: 80, c5xx: 1, egress: 36_100, within: 100 });
  expect(whole!.ms).toBeCloseTo(26.625);
  visit(10, { seconds: 20 });
  await pass(20);
  // Longer than the longest time that the router tells apart.
  expect(getHttpMetrics("shop-x1", 15).whole!.within).toBe(Infinity);
});

it("counts a lasting connection, but not its length as the time of an answer", async () => {
  await restart();
  visit(1, { code: "101", bytes: 9000, seconds: 3600 });
  await pass(20);
  expect(getHttpMetrics("shop-x1", 15).whole).toMatchObject({ total: 1, c2xx: 1, egress: 9000, ms: null, within: null });
});

it("goes on counting when the router starts again from zero", async () => {
  await restart();
  visit(10);
  await pass(20);
  lab.counters = {}; lab.times = {};
  await pass(20);
  visit(4);
  await pass(20);
  expect(total()).toBe(14);
});

it("tells apart no traffic and not looking", async () => {
  await restart();
  await pass(180);
  lab.router = false;
  await pass(300);
  lab.router = true;
  await pass(180);
  const { points, since } = getHttpMetrics("shop-x1", 60);
  expect(since).toBe(Date.UTC(2026, 11, 26, 8));
  // The chart always shows the hour that was asked for, also the part before anybody looked.
  expect(points).toHaveLength(61);
  expect(points[0]).toMatchObject({ ts: Date.now() - 3600_000, total: null });
  expect(points.slice(-13).map(({ total }) => total)).toEqual([null, 0, 0, 0, 0, null, null, null, null, 0, 0, 0, 0]);
  expect(lab.warned).toHaveBeenCalledOnce();
});

it("doesn't take Switchyard's own page checks for visitors", async () => {
  await restart();
  const check = () => { visit(1, { bytes: 5000 }); rememberVisit({ host: "shop.localhost", status: 200, bytes: 5000, ms: 52 }); };
  for (let i = 0; i < 10; i++) { check(); await pass(30); }
  expect(total()).toBe(0);
  expect(getHttpMetrics("shop-x1", 60).points.every(({ egress, ms }) => !egress && ms === null)).toBe(true);
  // A visitor in the same moment does count, with the own share taken away.
  check();
  visit(1, { bytes: 700, seconds: 2 });
  await pass(20);
  expect(getHttpMetrics("shop-x1", 60).points.at(-1)).toMatchObject({ total: 1, egress: 700 });
  expect(getHttpMetrics("shop-x1", 60).points.at(-1)).toMatchObject({ within: 5000 });
  expect(getHttpMetrics("shop-x1", 60).points.at(-1)!.ms!).toBeGreaterThan(1900);
  // The router may count a check a moment later than we do. One that it never counts is forgotten.
  rememberVisit({ host: "shop.localhost", status: 200, bytes: 5000, ms: 52 });
  await pass(20);
  visit(1, { bytes: 5000 });
  await pass(20);
  expect(total()).toBe(1);
  rememberVisit({ host: "shop.localhost", status: 200, bytes: 5000, ms: 52 });
  await pass(120);
  visit(1);
  await pass(20);
  expect(total()).toBe(2);
});

it("still knows the last day after a restart, also when the store starts later than the server", async () => {
  lab.store = new Map();
  await restart();
  visit(7);
  await pass(3600);
  lab.storeWorks = false;
  await restart();
  visit(2);
  await pass(60);
  expect(total()).toBe(2);
  lab.storeWorks = true;
  await pass(60);
  expect(total()).toBe(9);
  await restart();
  expect(total()).toBe(9);
  // Twice within one minute adds up, too.
  visit(1);
  await pass(20);
  await restart();
  visit(1);
  await pass(20);
  await restart();
  expect(total()).toBe(11);
  await pass(25 * 3600);
  expect(total()).toBe(0);
  expect(getHttpMetrics("shop-x1", 1440).points.length).toBeLessThanOrEqual(121);
});

it("doesn't mix up apps whose names begin alike", async () => {
  await restart();
  visit(1, { service: "shop-x1b-service-1@file" });
  visit(1, { service: "workshop-x1-service-1@file" });
  visit(1, { service: "shop-x1-12-websecure@docker" });
  await pass(20);
  expect(total()).toBe(1);
});

it("has nothing to say while the router can't be read", async () => {
  lab.router = false;
  await restart();
  await pass(100);
  expect(getHttpMetrics("shop-x1", 60)).toEqual({ available: false, since: null, whole: null, points: [] });
});

it("tells what came since a moment, minute by minute", async () => {
  await restart();
  visit(3);
  await pass(20);
  await pass(120);
  visit(4, { code: "500", seconds: 1 });
  visit(9, { service: "other-x2-service-1@file" });
  await pass(20);
  const start = Date.UTC(2026, 11, 26, 8);
  expect(trafficSince("shop-x1", 0)).toMatchObject({ available: true, since: start, whole: { total: 7, c5xx: 4 }, minutes: [{ at: start, total: 3 }, { at: start + 120_000, total: 4 }] });
  // A minute that has begun before counts as a whole.
  expect(trafficSince("shop-x1", start + 150_000)).toMatchObject({ whole: { total: 4 }, minutes: [{ total: 4 }] });
  expect(trafficSince("quiet-x3", 0)).toMatchObject({ available: true, whole: { total: 0, ms: null }, minutes: [] });
  delete (globalThis as Record<string, unknown>).__switchyardTraffic;
  expect(trafficSince("shop-x1", 0)).toEqual({ available: false, since: null, whole: null, minutes: [] });
});
