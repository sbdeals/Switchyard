import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const lab = vi.hoisted(() => ({
  services: [] as Record<string, unknown>[], zone: "America/New_York", available: true, since: 0,
  /** By name of the app: [moment, requests] */
  visits: {} as Record<string, [number, number][]>, errors: 0, refused: 0, asked: [] as { app: string; from: number }[],
  now: { status: "running", sample: { cpu: 0.24, memUsed: 12_582_912, memLimit: null } } as { status: string; sample: object | null },
  before: [] as { cpu: number; memUsed: number }[],
}));
vi.mock("../../traefik-metrics", () => ({
  trafficSince: (app: string, from: number) => {
    lab.asked.push({ app, from });
    if (!lab.available) return { available: false, since: null, whole: null, minutes: [] };
    const minutes = (lab.visits[app] ?? []).filter(([at]) => at >= from).map(([at, total]) => ({ at, total }));
    const total = minutes.reduce((sum, one) => sum + one.total, 0);
    return { available: true, since: lab.since, minutes, whole: { total, c4xx: total ? lab.refused : 0, c5xx: total ? lab.errors : 0, ms: total ? 4.2 : null, within: total ? 100 : null } };
  },
}));
vi.mock("../../docker", () => ({ readServiceStats: async () => ({ ...lab.now, containers: 1 }) }));
vi.mock("../../store", () => ({ queryMetrics: async () => lab.before }));
vi.mock("../../assistant/schedules", () => ({ ownerZone: () => lab.zone }));
vi.mock("../workspace", async () => {
  const { Refusal } = await import("../../core/route");
  return {
    visible: async () => ({ services: lab.services, projects: [] }),
    findApp: async (name: string) => { const found = lab.services.find((one) => one.name === name); if (!found) throw new Refusal(`There is no app "${name}".`); return found; },
    domainsOf: ({ domains }: { domains: object[] }) => domains, stateOf: () => ({ words: "running" }),
    targetOf: ({ id, name }: { id: string; name: string }) => ({ kind: "app", id, name }),
  };
});

import { numberTools } from "./numbers";

const app = (name: string, more: object = {}) => ({ kind: "application", id: name, name, appName: `${name}-x1`, domains: [{ host: `${name}.localhost` }], ...more });
const [tool] = numberTools;
const use = (input: object = {}) => tool.run(input, { actor: { kind: "assistant", name: "Friday" } } as never) as Promise<{ ok: boolean; text: string; summary: string }>;
/** On the owner's clock, New York in winter. */
const at = (day: number, hour: number, minute = 0) => Date.UTC(2026, 11, day, hour + 5, minute);

beforeEach(() => {
  vi.useFakeTimers({ now: at(26, 11, 30) });
  Object.assign(lab, {
    services: [app("shop"), app("old-shop"), app("orders-db", { kind: "database", domains: [] })], zone: "America/New_York", available: true, since: at(20, 0), asked: [], errors: 0, refused: 0,
    visits: { "shop-x1": [[at(25, 23, 59), 500], [at(26, 0, 0), 2], [at(26, 9, 10), 30], [at(26, 9, 55), 10], [at(26, 11, 5), 6]] }, before: [{ cpu: 0.1, memUsed: 10_485_760 }, { cpu: 3.1, memUsed: 14_680_064 }],
    now: { status: "running", sample: { cpu: 0.24, memUsed: 12_582_912, memLimit: null } },
  });
});
afterEach(() => { vi.useRealTimers(); });

it("counts today from midnight on the owner's clock, and says that these aren't people", async () => {
  const { ok, text, summary } = await use({ app: "shop" });
  expect(ok).toBe(true);
  expect(lab.asked).toEqual([{ app: "shop-x1", from: at(26, 0) }]);
  expect(text).toBe([
    "shop, today since midnight:",
    "Requests: 48. A request isn't a person: one look at a page is often several requests (the page, its pictures). Nobody counts people, so don't call them people.",
    "Errors: none",
    "An answer took 4 ms on average, and 19 of 20 took at most 100 ms.",
    "Requests by hour: 12 AM 2, 9 AM 40, 11 AM 6",
    "Processor: 0.2% of one core now, 1.6% on average, 3.1% at most",
    "Memory: 12 MB now, 14 MB at most",
  ].join("\n"));
  expect(summary).toBe("Looked at the numbers of shop: 48 requests today");
});

it("knows the last hour and the last 24 hours as well", async () => {
  const hour = await use({ app: "shop", time: "hour" });
  expect(lab.asked[0].from).toBe(at(26, 10, 30));
  expect(hour.text).toContain("shop, in the last hour:\nRequests: 6.");
  expect(hour.text).not.toContain("by hour");
  const day = await use({ app: "shop", time: "day" });
  // From a full hour, so that no hour of the day comes twice.
  expect(lab.asked[1].from).toBe(at(25, 12));
  expect(day.text).toContain("Requests by hour: 11 PM 500, 12 AM 2, 9 AM 40, 11 AM 6");
});

it("tells errors from pages that nobody has", async () => {
  Object.assign(lab, { errors: 3, refused: 1 });
  expect((await use({ app: "shop" })).text).toContain("Errors: 3 of 48 (6.3%). read_logs shows what went wrong.\nNot found or refused: 1");
});

it("doesn't call unknown what is zero, nor zero what is unknown", async () => {
  expect((await use({ app: "old-shop" })).text).toContain("Requests: none\n");
  lab.since = at(26, 10, 59);
  expect((await use({ app: "old-shop" })).text).toContain("Requests: none. Known only since 10:59 AM, nothing was counted before.");
  lab.available = false;
  const { text, summary } = await use({ app: "shop" });
  expect(text).toContain("Requests: UNKNOWN, because the router can't be asked right now.");
  expect(summary).toBe("Looked at the numbers of shop: its requests are unknown");
});

it("says what a database uses, which nobody can visit", async () => {
  lab.before = [];
  const { text } = await use({ app: "orders-db" });
  expect(text).toBe("orders-db, today since midnight:\nRequests: it has no web address, so there are none to count.\nProcessor: 0.2% of one core now\nMemory: 12 MB now");
  lab.now = { status: "not-running", sample: null };
  expect((await use({ app: "orders-db" })).text).toContain("It isn't running, so it uses nothing right now.");
  lab.now = { status: "unavailable", sample: null };
  expect((await use({ app: "orders-db" })).text).toContain("Processor and memory: UNKNOWN right now.");
});

it("compares all apps when none is named, the busiest first", async () => {
  lab.visits["old-shop-x1"] = [[at(26, 8), 90]];
  lab.errors = 1;
  const { text, summary } = await use();
  expect(text).toBe([
    "All apps, today since midnight. A request isn't a person: one look at a page is often several requests (the page, its pictures). Nobody counts people, so don't call them people.",
    "- old-shop: 90 requests, 1 error, 4 ms per answer on average",
    "- shop: 48 requests, 1 error, 4 ms per answer on average",
    "- orders-db: no web address, so nothing to count",
    "Name one app to see its hours, processor and memory.",
  ].join("\n"));
  expect(summary).toBe("Compared the numbers of your 3 apps");
  lab.services = [];
  expect((await use()).text).toBe("There are no apps yet.");
});
