import "server-only";

import { isSecretLogKey } from "@/lib/log-secret-policy";
import { resolveTarget, runSql } from "@/lib/postgres";
import { InputError, normalizeRows } from "./normalize";
import { MAX_EVENTS, type EventTable, type Mapping } from "./types";

type FlowRequest = { serviceId: string } & (
  | { op: "tables" }
  | { op: "events"; schema: string; table: string; mapping: Mapping }
);

function exactFields(value: unknown, fields: string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
}

// Both directions use the same policy. A hand-crafted request can't select
// a field hidden by the catalog, nor can a database invent SQL fragments.
function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(value) &&
    !isSecretLogKey(value) &&
    !/^(?:pg_|information_schema$)|password|passwd|credential|token|secret|(?:^|_)(?:pwd|pass|session|cookie|jwt|salt|email|phone|url|uri|env)(?:_|$)/i
      .test(value.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/([A-Z])([A-Z][a-z])/g, "$1_$2"));
}

export function isFlowRequest(body: unknown): body is FlowRequest {
  const base = ["op", "serviceId"];
  if (!exactFields(body, base) && !exactFields(body, [...base, "schema", "table", "mapping"])) return false;
  if (typeof body.serviceId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(body.serviceId)) return false;
  if (body.op === "tables") return Object.keys(body).length === base.length;
  if (body.op !== "events" || !identifier(body.schema) || !identifier(body.table) ||
      !exactFields(body.mapping, ["id", "stage", "at"])) return false;
  const names = Object.values(body.mapping);
  return names.every(identifier) && new Set(names).size === 3;
}

const MAX_COLUMNS = 4096;
// Ordinary heap tables only. Exclude computed expressions, custom types and
// relations whose reads could implicitly invoke user code or remote servers.
const catalog = `
  SELECT n.nspname AS schema_name, c.relname AS table_name, a.attname AS column_name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    JOIN pg_catalog.pg_am am ON am.oid = c.relam
   WHERE c.relkind = 'r' AND am.amname = 'heap'
     AND NOT c.relispartition AND NOT c.relrowsecurity AND NOT c.relhasrules
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhrelid = c.oid OR i.inhparent = c.oid)
     AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
     AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
     AND t.typnamespace = 'pg_catalog'::regnamespace
     AND t.typname IN ('text','varchar','bpchar','uuid','int2','int4','int8','timestamp','timestamptz','date')
   ORDER BY n.nspname, c.relname, a.attnum
   LIMIT ${MAX_COLUMNS + 1}`;

type Target = NonNullable<Awaited<ReturnType<typeof resolveTarget>>>;

// Labels, unlike case IDs, are visible. Guard against an accidentally selected
// field echoing the container's own password even under an innocuous name.
function echoesPassword(value: string, { identity: { password } }: Target) {
  return password && (value === password || (password.length >= 6 && value.includes(password)));
}

async function read(target: Target, sql: string, headers: string[]) {
  const result = await runSql(target, sql, true, true);
  // Never return psql messages. They can contain records and connection details.
  if (!result.ok || !result.grid || result.truncated ||
      result.grid.columns.length !== headers.length || result.grid.columns.some((field, i) => field !== headers[i])) {
    throw new InputError("Could not read a complete result. Check the database and try a smaller event table.");
  }
  return result.grid.rows;
}

async function discoverTables(target: Target) {
  const rows = await read(target, catalog, ["schema_name", "table_name", "column_name"]);
  if (rows.length > MAX_COLUMNS) throw new InputError("Choose a database with at most 4,096 eligible columns.");
  const tables = new Map<string, EventTable>();
  for (const [schema, table, column] of rows) {
    if (!identifier(schema) || !identifier(table) || !identifier(column)) continue;
    if ([schema, table, column].some((name) => echoesPassword(name, target))) continue;
    const key = `${schema}.${table}`;
    const entry = tables.get(key) ?? { schema, table, columns: [] };
    entry.columns.push(column);
    tables.set(key, entry);
  }
  return [...tables.values()].filter((entry) => entry.columns.length >= 3);
}

/** The caller has checked appName against the current user's managed databases.
 * The client supplies no container identity, URL, credentials or SQL. */
export async function readFlowprint(appName: string, body: FlowRequest) {
  const target = await resolveTarget(appName, undefined, true);
  if (!target || ![target.identity.user, target.identity.db].every((s) => /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$/.test(s))) {
    throw new InputError("Choose a single running Postgres database with a local user and database name.");
  }
  const tables = await discoverTables(target);
  if (body.op === "tables") return { tables };

  const match = tables.find((entry) => entry.schema === body.schema && entry.table === body.table);
  const { id, stage, at } = body.mapping;
  if (!match || ![id, stage, at].every((name) => match.columns.includes(name))) {
    throw new InputError("The selected table or columns are unavailable. Choose the source again.");
  }

  // Every interpolated name passed the catalog's ASCII allowlist. Qualify the
  // relation, exclude inherited rows, and let oversized values fail validation
  // as NULL. Never return a truncated prefix as a complete process map.
  const field = (name: string, maxBytes: number) =>
    `CASE WHEN octet_length("${name}"::text) <= ${maxBytes} THEN "${name}"::text END`;
  const sql = `SELECT ${field(id, 1024)} AS case_id, ${field(stage, 192)} AS stage, ${field(at, 64)} AS event_time
                 FROM ONLY "${match.schema}"."${match.table}" LIMIT ${MAX_EVENTS + 1}`;
  const rows = await read(target, sql, ["case_id", "stage", "event_time"]);
  const events = normalizeRows(rows);
  if (events.some(({ stage }) => echoesPassword(stage, target))) {
    throw new InputError("Choose a column with public stage names only.");
  }
  return { events };
}
