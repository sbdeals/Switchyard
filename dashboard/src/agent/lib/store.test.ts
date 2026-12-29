import { afterEach, beforeEach, expect, it, vi } from "vitest";

const pg = vi.hoisted(() => ({ asked: [] as { sql: string; values?: unknown[] }[], fail: "" }));
vi.mock("pg", () => ({
  Pool: class {
    on() {}
    async query(sql: string, values?: unknown[]) {
      if (pg.fail && sql.includes(pg.fail)) throw new Error("connection refused");
      pg.asked.push({ sql, values });
      return { rows: [{ service: "shop-x1-service-1@file", ts: "1000", sums: { c2xx: 2 } }] };
    }
  },
}));

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("SWITCHYARD_STORE_URL", "postgresql://switchyard:x@metrics:5432/switchyard");
  Object.assign(pg, { asked: [], fail: "" });
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.useRealTimers(); });
const into = (table: string) => pg.asked.filter(({ sql }) => sql.startsWith(`INSERT INTO ${table}`));

it("shares existing history and only creates, updates and prunes the traffic table", async () => {
  vi.useFakeTimers();
  const agent = await import("./store");
  const workspace = await import("@/lib/store");
  expect(agent.queryLogs).toBe(workspace.queryLogs);
  expect(agent.queryMetrics).toBe(workspace.queryMetrics);
  expect(agent.storeAvailable).toBe(workspace.storeAvailable);
  const now = Date.now();
  const rows = [{ service: "shop", ts: now, sums: { c2xx: 2 } }];
  await agent.writeTraffic(rows);
  await agent.writeTraffic(rows);
  const prunes = () => pg.asked.filter(({ sql }) => sql.startsWith("DELETE FROM traffic_minutes"));
  expect(prunes().map(({ values }) => values)).toEqual([[now - 86_400_000]]);
  vi.setSystemTime(now + 3_600_000);
  await agent.writeTraffic(rows);
  expect(prunes()).toHaveLength(2);
  expect(pg.asked.filter(({ sql }) => sql.startsWith("CREATE TABLE"))).toHaveLength(1);
  expect(pg.asked.every(({ sql }) => !/log_lines|metric_samples|replay_observations/.test(sql))).toBe(true);
});

it("tells traffic that is written apart from traffic that has to be tried again", async () => {
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { readTraffic, writeTraffic } = await import("./store");
  const rows = [{ service: "shop-x1-service-1@file", ts: 1000, sums: { c2xx: 2 } }];
  expect(await writeTraffic(rows)).toBe(true);
  expect(into("traffic_minutes")[0].values).toEqual([["shop-x1-service-1@file"], [1000], ['{"c2xx":2}']]);
  expect(await readTraffic(0)).toEqual(rows);
  pg.fail = "traffic_minutes (service";
  expect(await writeTraffic(rows)).toBe(false);
  expect(await readTraffic(0)).toBeNull();
  expect(warned).toHaveBeenCalledOnce();
});
