import { json } from "@/lib/platform/api";
import { createTextRedactor } from "@/lib/error-redaction";
import { redactOutput, serviceCommand, serviceSecrets } from "../access";
import {
  fetchRows,
  listTables,
  listTargets,
  resolveTarget,
  runUserQuery,
} from "@/lib/postgres";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Backend for the service drawer's "Data" tab: a read-only-by-default Postgres
 * browser. Every operation runs by docker-exec'ing `psql` inside the service's
 * own container as its container-env POSTGRES_USER/DB — no external connection,
 * no user-supplied credentials (see lib/postgres.ts and lib/docker.ts).
 *
 * Security:
 *  - AuthN/Z: requireAppAccess opens the sealed session, validates it against
 *    Dokploy with this user's cookie, and loads their service tree on EVERY
 *    request before Docker access. Invalid sessions return 401, unowned apps
 *    403, and unavailable authorization 503. The proxy is only a coarse gate.
 *  - Read-only: PostgreSQL enforces read-only transactions unless the request
 *    explicitly sets allowWrites. The classifier also rejects statement batches
 *    and provides early feedback (lib/postgres.ts #classifyStatement).
 *  - Read-only SQL uses psql --command so meta-commands are not interpreted;
 *    write mode uses stdin. Neither uses a shell (see runPsqlCsv).
 *    Catalog-sourced identifiers are double-quoted.
 */

// Ops (documentation of the discriminated request shapes):
//   { op: "targets" }
//   { op: "tables";  target? }
//   { op: "rows";    target?, schema, table, limit?, offset? }
//   { op: "query";   target?, sql, allowWrites? }
const bad = (error: string, status = 400) => json({ error }, status);

export async function POST(request: Request) {
  const access = await serviceCommand(request);
  if (access instanceof Response) return access;
  const { app, body, allowed } = access;
  const op = body.op;
  if (op !== "targets" && op !== "tables" && op !== "rows" && op !== "query") {
    return bad("Invalid operation.");
  }
  if (body.target !== undefined && (typeof body.target !== "string" || !body.target)) {
    return bad("Invalid Postgres target.");
  }

  try {
    if (op === "targets") {
      const targets = await listTargets(app);
      return json({ targets });
    }

    const target = await resolveTarget(app, body.target);
    if (!target) {
      return bad("No running Postgres container found for this service.", 404);
    }
    // A stale selector may resolve to the last remaining container. Never
    // direct an approved write to a different database after a redeploy.
    if (body.target && target.meta.key !== body.target && op === "query" && body.allowWrites === true) {
      return bad("Postgres target changed. Select the database again.", 409);
    }
    const secrets = serviceSecrets(request, allowed, app);
    if (target.identity.password) secrets.push(target.identity.password);
    const redact = redactOutput(secrets);
    // psql may echo credentials as data as well as in a notice, including
    // when a write-mode command reads its environment. Keep SQL NULL intact.
    const redactCell = createTextRedactor(secrets, "***");
    const rows = (values: (string | null)[][]) =>
      values.map(row => row.map(value => value === null ? null : redactCell(value)));

    if (op === "tables") {
      const res = await listTables(target);
      if (!res.ok) return bad(redact(res.error), 422);
      return json({ target: target.meta, schemas: res.schemas });
    }

    if (op === "rows") {
      const schema = typeof body.schema === "string" ? body.schema : "";
      const table = typeof body.table === "string" ? body.table : "";
      if (!schema || !table) return bad("Missing schema or table.");
      const res = await fetchRows(
        target,
        schema,
        table,
        typeof body.limit === "number" ? body.limit : 50,
        typeof body.offset === "number" ? body.offset : 0,
      );
      if (!res.ok) return bad(redact(res.error), 422);
      return json({ ...res.page, rows: rows(res.page.rows) });
    }

    const sql = typeof body.sql === "string" ? body.sql : "";
    const allowWrites = body.allowWrites === true;
    const res = await runUserQuery(target, sql, allowWrites);
    if (!res.ok) {
      // 403 when the read-only guard rejected a write; 422 for a SQL error.
      return json(
        { error: redact(res.error ?? "Query failed."), readonlyRejected: res.readonlyRejected ?? false },
        res.readonlyRejected ? 403 : 422,
      );
    }
    return json({
      columns: res.grid?.columns.map(redactCell) ?? [],
      rows: rows(res.grid?.rows ?? []),
      rowCount: res.rowCount ?? 0,
      ms: res.ms ?? 0,
      messages: res.messages ? redact(res.messages) : undefined,
      truncated: res.truncated ?? false,
    });
  } catch {
    return bad("Postgres unavailable. Check the container and try again.", 503);
  }
}
