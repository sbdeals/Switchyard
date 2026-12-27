import { Pool } from "pg";
import { FRAME_COUNT, HEALTH_ORDER, REPLAY_RANGES, REPLAY_SERVICE_LIMIT, type Observation, type ReplayRange } from "./types";

// A service that moves environments or is recreated under an old name
// must never inherit evidence by app name alone.
export interface ReplayIdentity {
  projectId: string;
  environmentId: string;
  kind: string;
  id: string;
  appName: string;
}

const STORE_URL = process.env.SWITCHYARD_STORE_URL;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS replay_observations (
    project_id text NOT NULL,
    environment_id text NOT NULL,
    kind text NOT NULL,
    service_id text NOT NULL,
    app_name text NOT NULL,
    ts bigint NOT NULL,
    health text NOT NULL,
    running integer,
    total integer,
    cpu double precision,
    memory double precision,
    errors integer,
    PRIMARY KEY (project_id, environment_id, kind, service_id, app_name, ts)
  );
  CREATE INDEX IF NOT EXISTS replay_observations_ts ON replay_observations (ts);`;

// Isolate DDL failures, slow reads and retry state from the collector's metrics
// and log pool. This uses the same database, with two bounded connections.
let pool: Pool | null = null;
let schema: Promise<void> | null = null;
let retryAt = 0;

function unavailable(current: Pool | null) {
  if (current !== pool) return;
  if (!retryAt) console.warn("[replay] History unavailable. Retrying in one minute.");
  retryAt = Date.now() + 60_000;
  schema = null;
}

async function withReplayStore<T>(run: (p: Pool) => Promise<T>): Promise<T | null> {
  if (!STORE_URL || Date.now() < retryAt) return null;
  let current = pool;
  try {
    if (!current) {
      const created = new Pool({
        connectionString: STORE_URL, max: 2, connectionTimeoutMillis: 2_000,
        statement_timeout: 4_000, query_timeout: 5_000,
      });
      created.on("error", () => unavailable(created));
      current = pool = created;
    }
    const ready = schema ??= current.query(SCHEMA).then(() => undefined);
    await ready;
    const result = await run(current);
    if (ready === schema) retryAt = 0;
    return result;
  } catch {
    unavailable(current);
    return null;
  }
}

function key(identity: ReplayIdentity) {
  return [identity.projectId, identity.environmentId, identity.kind, identity.id, identity.appName];
}

function validIdentity(identity: ReplayIdentity) {
  return key(identity).every((part) => typeof part === "string" && part.trim() && !part.includes("\0"));
}

function validObservation(o: Observation) {
  return HEALTH_ORDER.includes(o.health) && Number.isSafeInteger(o.ts) && o.ts > 0 &&
    Number.isSafeInteger(o.samples) && o.samples > 0 &&
    [o.running, o.total, o.errors].every((n) => n === null || (Number.isSafeInteger(n) && n >= 0)) &&
    [o.cpu, o.memory].every((n) => n === null || (Number.isFinite(n) && n >= 0));
}

// pg returns bigint (including count and sum of integer) as decimal strings.
function integer(value: unknown): number {
  if (typeof value === "number") return value;
  return typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
}

/** One scoped sample per collector tick. The record has no free-form payload. */
export async function writeReplayObservation(identity: ReplayIdentity, o: Observation): Promise<void> {
  if (!validIdentity(identity) || identity.id !== o.id || !validObservation(o) || o.samples !== 1) return;
  await withReplayStore((p) => p.query(
    `INSERT INTO replay_observations (
       project_id, environment_id, kind, service_id, app_name, ts,
       health, running, total, cpu, memory, errors
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT DO NOTHING`,
    [...key(identity), o.ts, o.health, o.running, o.total, o.cpu, o.memory, o.errors],
  ));
}

/** Only call with identities revalidated for this request. One row per service
 * per (start, end] frame. Subtracting 1 ms before integer division keeps an
 * exact boundary timestamp in the frame that just ended. */
export async function queryReplayObservations(
  identities: ReplayIdentity[], range: ReplayRange, until: number,
): Promise<Observation[] | null> {
  if (!STORE_URL || !Object.hasOwn(REPLAY_RANGES, range) || !Number.isSafeInteger(until) ||
      until <= 0 || identities.length > REPLAY_SERVICE_LIMIT || !identities.every(validIdentity)) return null;
  if (identities.length === 0) return [];
  const ids = new Set(identities.map((identity) => identity.id));
  if (ids.size !== identities.length) return null;

  const since = until - REPLAY_RANGES[range];
  const width = REPLAY_RANGES[range] / FRAME_COUNT;
  const limit = identities.length * FRAME_COUNT;
  const keys = identities.map(key);
  const columns = keys[0].map((_, index) => keys.map((k) => k[index]));
  return withReplayStore(async (p) => {
    // unnest zips the columns so no cross-product of authorized fields can
    // match. Window functions preserve independent peaks even when a different
    // sample provided the worst health and associated replica counts.
    const { rows } = await p.query(
      `WITH scoped AS (
         SELECT service_id, ts, health, running, total, cpu, memory, errors,
                (ts - $6::bigint - 1) / $8::bigint AS frame
           FROM replay_observations
           JOIN unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[])
             AS wanted(project_id, environment_id, kind, service_id, app_name)
             USING (project_id, environment_id, kind, service_id, app_name)
          WHERE ts > $6 AND ts <= $7
       )
       SELECT DISTINCT ON (service_id, frame) service_id, ts, health, running, total,
              max(cpu) OVER w AS cpu, max(memory) OVER w AS memory,
              sum(errors) OVER w AS errors, count(*) OVER w AS samples
         FROM scoped
         WINDOW w AS (PARTITION BY service_id, frame)
         ORDER BY service_id, frame, array_position($9::text[], health), ts DESC
         LIMIT $10`,
      [...columns, since, until, width, HEALTH_ORDER, limit],
    );

    if (rows.length > limit) return null;
    const observations: Observation[] = [];
    for (const row of rows) {
      const o: Observation = {
        id: row.service_id, ts: integer(row.ts), health: row.health,
        running: row.running, total: row.total, cpu: row.cpu, memory: row.memory,
        errors: row.errors === null ? null : integer(row.errors), samples: integer(row.samples),
      };
      if (!ids.has(o.id) || o.ts <= since || o.ts > until || !validObservation(o)) return null;
      observations.push(o);
    }
    return observations;
  });
}

export async function pruneReplayObservations(before: number): Promise<void> {
  await withReplayStore((p) => p.query("DELETE FROM replay_observations WHERE ts < $1", [before]));
}

export async function closeReplayStore(): Promise<void> {
  const p = pool;
  pool = null;
  schema = null;
  retryAt = 0;
  if (p) await p.end();
}
