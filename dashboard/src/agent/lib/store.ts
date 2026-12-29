import { Pool } from "pg";

// The dashboard owns the metric_samples and log_lines tables. The agent only
// reads them, so both history APIs use the same schema and health checks.
export { queryLogs, queryMetrics, storeAvailable, storeEnabled } from "@/lib/store";

const STORE_URL = process.env.SWITCHYARD_STORE_URL;
const SCHEMA = `CREATE TABLE IF NOT EXISTS traffic_minutes (
  service text   NOT NULL,
  ts      bigint NOT NULL,
  sums    jsonb  NOT NULL,
  PRIMARY KEY (service, ts)
)`;

// Traffic is written serially by startTraffic(). Keep its failures and backoff
// independent of the dashboard's metrics, replay and log queries.
let pool: Pool | undefined;
let ready: Promise<unknown> | undefined;
let retryAt = 0;
let nextPrune = 0;

function unavailable(): void {
  if (!retryAt) console.warn("[traffic] Could not save or read traffic history. Retrying in one minute.");
  retryAt = Date.now() + 60_000;
  ready = undefined;
}

async function withTraffic<T>(fallback: T, work: (pool: Pool) => Promise<T>): Promise<T> {
  if (!STORE_URL || Date.now() < retryAt) return fallback;
  try {
    if (!pool) {
      pool = new Pool({ connectionString: STORE_URL, max: 1, connectionTimeoutMillis: 2_000, query_timeout: 5_000 });
      pool.on("error", unavailable);
    }
    ready ??= pool.query(SCHEMA);
    await ready;
    const result = await work(pool);
    retryAt = 0;
    return result;
  } catch {
    unavailable();
    return fallback;
  }
}

/** The charts show one day. */
export const TRAFFIC_KEPT_MS = 24 * 60 * 60_000;

/** What went through the router to one app in one minute. See lib/traefik-metrics.ts. */
export interface TrafficRow { service: string; ts: number; sums: object }

/** false: it couldn't be written, so it has to be tried again. */
export async function writeTraffic(rows: TrafficRow[]): Promise<boolean> {
  return withTraffic(false, async (p) => {
    await p.query(
      `INSERT INTO traffic_minutes (service, ts, sums) SELECT * FROM unnest($1::text[], $2::bigint[], $3::jsonb[])
       ON CONFLICT (service, ts) DO UPDATE SET sums = excluded.sums`,
      [rows.map(({ service }) => service), rows.map(({ ts }) => ts), rows.map(({ sums }) => JSON.stringify(sums))],
    );
    // The public collector prunes metrics and logs. Only this writer owns traffic.
    const now = Date.now();
    if (now >= nextPrune) {
      await p.query("DELETE FROM traffic_minutes WHERE ts < $1", [now - TRAFFIC_KEPT_MS]);
      nextPrune = now + 60 * 60_000;
    }
    return true;
  });
}

/** null: it isn't known, because the store doesn't answer. */
export async function readTraffic(sinceMs: number): Promise<TrafficRow[] | null> {
  return withTraffic<TrafficRow[] | null>(null, async (p) => {
    const { rows } = await p.query("SELECT service, ts, sums FROM traffic_minutes WHERE ts >= $1", [sinceMs]);
    return rows.map(({ service, ts, sums }) => ({ service, ts: Number(ts), sums }));
  });
}
