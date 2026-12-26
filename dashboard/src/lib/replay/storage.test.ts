import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReplayIdentity } from "../store";
import { FRAME_COUNT, REPLAY_RANGES, REPLAY_SERVICE_LIMIT, type Observation, type ReplayRange } from "./types";

const db = vi.hoisted(() => ({
  create: vi.fn(),
  query: vi.fn(),
  end: vi.fn(),
  on: vi.fn(),
}));

vi.mock("pg", () => ({
  Pool: class {
    constructor(options: unknown) { db.create(options); }
    query = db.query;
    end = db.end;
    on = db.on;
  },
}));

const until = Date.parse("2026-12-25T14:30:00Z");
const app: ReplayIdentity = {
  projectId: "shop", environmentId: "production", kind: "application",
  id: "storefront", appName: "quoted,'name",
};
const sql: ReplayIdentity = { ...app, id: "orders", kind: "postgres", appName: "db" };
const sample: Observation = {
  id: app.id, ts: until, health: "degraded", running: 1, total: 2, cpu: 155, memory: 80.6, errors: 2, samples: 1,
};
const row = {
  service_id: app.id, ts: String(until), health: "degraded", running: 1, total: 2,
  cpu: 155, memory: 80.6, errors: "2", samples: "3", extra: "never copied",
};

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubEnv("SWITCHYARD_STORE_URL", "postgres://store.example.test");
  db.query.mockResolvedValue({ rows: [] });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("replay evidence store", () => {
  it("does not open a pool when the store is off", async () => {
    vi.stubEnv("SWITCHYARD_STORE_URL", "");
    const store = await import("../store");
    await store.writeReplayObservation(app, sample);
    await store.pruneOld(1, 2);
    expect(await store.queryReplayObservations([app], "30m", until)).toBeNull();
    expect(db.create).not.toHaveBeenCalled();
  });

  it("initializes once, keys by the full identity and persists only allowlisted fields", async () => {
    const { writeReplayObservation } = await import("../store");
    const input = { ...sample, title: "hidden", logs: ["hidden"] };
    await Promise.all([writeReplayObservation(app, input), writeReplayObservation(app, input)]);
    expect(db.create).toHaveBeenCalledOnce();
    expect(db.query).toHaveBeenCalledTimes(3);
    expect(db.query.mock.calls[0][0]).toContain("PRIMARY KEY (project_id, environment_id, kind, service_id, app_name, ts)");
    const [text, args] = db.query.mock.calls[1];
    expect(text).toContain("INSERT INTO replay_observations");
    expect(text).toContain("ON CONFLICT DO NOTHING");
    expect(text).not.toContain(app.appName);
    expect(args).toEqual(["shop", "production", "application", "storefront", app.appName,
      until, "degraded", 1, 2, 155, 80.6, 2]);
  });

  it("rejects misattributed and invalid samples before SQL", async () => {
    const { writeReplayObservation } = await import("../store");
    await writeReplayObservation(sql, sample);
    await writeReplayObservation({ ...app, appName: "" }, sample);
    for (const invalid of [{ samples: 2 }, { errors: -1 }, { cpu: Infinity }, { running: NaN }, { ts: 0 }]) {
      await writeReplayObservation(app, { ...sample, ...invalid });
    }
    expect(db.create).not.toHaveBeenCalled();
  });

  it.each(Object.keys(REPLAY_RANGES) as ReplayRange[])("requests one bounded %s history with zipped identities", async (range) => {
    const { queryReplayObservations } = await import("../store");
    const since = until - REPLAY_RANGES[range];
    const width = REPLAY_RANGES[range] / FRAME_COUNT;
    const missing = { service_id: sql.id, ts: String(since + width), health: "unknown",
      running: null, total: null, cpu: null, memory: null, errors: null, samples: "1" };
    db.query.mockResolvedValueOnce({}).mockResolvedValueOnce({ rows: [row, missing] });
    expect(await queryReplayObservations([app, sql], range, until)).toEqual([
      { ...sample, samples: 3 },
      { id: sql.id, ts: since + width, health: "unknown", running: null, total: null,
        cpu: null, memory: null, errors: null, samples: 1 },
    ]);
    expect(db.query).toHaveBeenCalledTimes(2);
    const [text, args] = db.query.mock.calls[1];
    expect(text).toContain("JOIN unnest(");
    expect(text).toContain("USING (project_id, environment_id, kind, service_id, app_name)");
    expect(text).toContain("ts > $6 AND ts <= $7");
    expect(text).toContain("(ts - $6::bigint - 1) / $8::bigint");
    expect(text).toContain("array_position($9::text[], health), ts DESC");
    expect(text).toContain("LIMIT $10");
    expect(text).not.toContain(app.appName);
    expect(args).toEqual([["shop", "shop"], ["production", "production"], ["application", "postgres"],
      [app.id, sql.id], [app.appName, sql.appName], since, until, width,
      ["not-running", "degraded", "checking", "scaled", "idle", "running", "unknown"], 2 * FRAME_COUNT]);
  });

  it("short-circuits empty, ambiguous, malformed or oversized scopes and invalid windows", async () => {
    const { queryReplayObservations } = await import("../store");
    const many = Array.from({ length: REPLAY_SERVICE_LIMIT + 1 }, (_, i) => ({ ...app, id: String(i) }));
    expect(await queryReplayObservations([], "30m", until)).toEqual([]);
    for (const ids of [many, [app, { ...sql, id: app.id }], [{ ...app, environmentId: " " }]]) {
      expect(await queryReplayObservations(ids, "30m", until)).toBeNull();
    }
    expect(await queryReplayObservations([app], "toString" as ReplayRange, until)).toBeNull();
    expect(await queryReplayObservations([app], "1h", NaN)).toBeNull();
    expect(db.create).not.toHaveBeenCalled();
  });

  it("fails closed on invalid, unexpected or out-of-window observations", async () => {
    const { queryReplayObservations } = await import("../store");
    await queryReplayObservations([app], "30m", until); // initialize
    for (const bad of [
      { service_id: sql.id }, { ts: until - REPLAY_RANGES["30m"] }, { ts: until + 1 },
      { health: "hidden" }, { cpu: NaN }, { memory: Infinity }, { errors: " " }, { total: -1 },
      { samples: "9999999999999999999" }, { samples: 0 }, { running: "2" },
    ]) {
      db.query.mockResolvedValueOnce({ rows: [{ ...row, ...bad }] });
      expect(await queryReplayObservations([app], "30m", until)).toBeNull();
    }
    db.query.mockResolvedValueOnce({ rows: Array(FRAME_COUNT + 1).fill(row) });
    expect(await queryReplayObservations([app], "30m", until)).toBeNull();
  });

  it("prunes using the metrics cutoff, separately from raw logs", async () => {
    const { pruneOld } = await import("../store");
    await pruneOld(60_000, 10_000, until);
    expect(db.query).toHaveBeenCalledWith("DELETE FROM replay_observations WHERE ts < $1", [until - 60_000]);
    expect(db.query).toHaveBeenCalledWith("DELETE FROM log_lines WHERE ts < $1", [until - 10_000]);
  });

  it("isolates recorder DDL failures, hides diagnostics and retries without blocking metrics or logs", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = await import("../store");
    db.query.mockRejectedValueOnce(Object.assign(new Error("credentials hidden"), { code: "42501" }));
    await store.writeReplayObservation(app, sample);
    expect(await store.queryReplayObservations([app], "30m", until)).toBeNull();
    expect(db.query).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("credentials");
    expect(store.storeAvailable()).toBe(true);
    await store.queryMetrics(app.appName, until);
    await store.queryLogs(app.appName, until);
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining("FROM metric_samples"), expect.any(Array));
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining("FROM log_lines"), expect.any(Array));
    vi.advanceTimersByTime(60_000);
    expect(await store.queryReplayObservations([app], "30m", until)).toEqual([]);
    expect(db.query.mock.calls.filter(([text]) => text.includes("CREATE TABLE IF NOT EXISTS replay_observations"))).toHaveLength(2);
    await store.closeStore();
    expect(db.end).toHaveBeenCalledTimes(2);
  });
});
