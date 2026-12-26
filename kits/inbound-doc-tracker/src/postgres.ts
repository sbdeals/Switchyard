import { Pool, type PoolClient } from "pg";
import { HttpError } from "./http.js";
import type { Alert, Document, DocumentState, LifecycleEvent } from "./model.js";
import { emptyPipeline, type Detail, type DocumentStore, type Intake, type Summary } from "./store.js";

// Keep potentially large attachment payloads out of pipeline and sweep queries.
const schema = `
CREATE TABLE IF NOT EXISTS documents (
  id text PRIMARY KEY,
  sequence bigserial UNIQUE,
  content_hash text NOT NULL UNIQUE,
  idempotency_key text NOT NULL UNIQUE,
  document jsonb NOT NULL,
  body text NOT NULL,
  attachments jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS document_events (
  sequence bigserial PRIMARY KEY,
  document_id text NOT NULL REFERENCES documents(id),
  event jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS document_events_parent ON document_events(document_id, sequence);
CREATE TABLE IF NOT EXISTS alerts (
  id text PRIMARY KEY,
  document_id text NOT NULL REFERENCES documents(id),
  alert jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS alerts_parent ON alerts(document_id);
`;

export class PostgresStore implements DocumentStore {
  readonly mode = "postgres";

  private constructor(private pool: Pool) {}

  async healthCheck() {
    await this.pool.query("SELECT 1");
  }

  static async open(connectionString: string) {
    const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 15_000 });
    pool.on("error", () => console.error("PostgreSQL connection lost"));
    try {
      await pool.query(schema);
      return new PostgresStore(pool);
    } catch (error) {
      await pool.end();
      throw error;
    }
  }

  private async transaction<T>(run: (client: PoolClient) => Promise<T>) {
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query("BEGIN");
      const result = await run(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // A connection in an unknown transaction state must leave the pool.
        discard = true;
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  async insert({ document, payload, event, idempotencyKey }: Intake) {
    return this.transaction(async client => {
      const result = await client.query(
        "INSERT INTO documents(id,content_hash,idempotency_key,document,body,attachments) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING",
        [document.id, document.contentHash, idempotencyKey, document, payload.body, JSON.stringify(payload.attachments)],
      );
      if (!result.rowCount) {
        const existing = await client.query<{ document: Document }>(
          "SELECT document FROM documents WHERE idempotency_key=$1 OR content_hash=$2 ORDER BY (idempotency_key=$1) DESC LIMIT 1",
          [idempotencyKey, document.contentHash],
        );
        return { document: existing.rows[0].document, deduplicated: true };
      }
      await client.query("INSERT INTO document_events(document_id,event) VALUES($1,$2)", [document.id, event]);
      return { document, deduplicated: false };
    });
  }

  async list() {
    const { rows } = await this.pool.query<{ document: Document }>("SELECT document FROM documents ORDER BY sequence DESC");
    return rows.map(row => row.document);
  }

  // Health and stats polls need one consistent snapshot, without transferring
  // document metadata or alert history to the application.
  async summary(): Promise<Summary> {
    const { rows: [summary] } = await this.pool.query<Summary>(`
      WITH stages AS (
        SELECT document->>'status' AS status, count(*) AS count,
               sum((document->>'activeAlerts')::int) AS active,
               sum((document->>'classificationMs')::int) AS duration,
               count(document->>'classificationMs') AS timed
        FROM documents GROUP BY 1
      )
      SELECT coalesce(jsonb_object_agg(status, count), '{}'::jsonb) AS pipeline,
             coalesce(sum(active), 0)::int AS "activeAlerts",
             coalesce(sum(count) FILTER (WHERE status IN ('received', 'classifying')), 0)::int AS "queueDepth",
             coalesce(round(sum(duration) / nullif(sum(timed), 0)), 0)::int AS "averageClassificationMs",
             (SELECT jsonb_build_object(
                'total', count(*),
                'active', count(*) FILTER (WHERE alert->>'acknowledgedAt' IS NULL AND alert->>'resolvedAt' IS NULL),
                'acknowledged', count(alert->>'acknowledgedAt'),
                'resolved', count(alert->>'resolvedAt')
              ) FROM alerts) AS "alertCounts"
      FROM stages`);
    return { ...summary, pipeline: { ...emptyPipeline(), ...summary.pipeline } };
  }

  async detail(id: string, metadataOnly = false) {
    const { rows } = await this.pool.query<Detail>(`
      SELECT document,
        jsonb_build_object('body', body, 'attachments', CASE WHEN $2 THEN document->'attachments' ELSE attachments END) AS payload,
        COALESCE((SELECT jsonb_agg(event ORDER BY sequence) FROM document_events WHERE document_id=$1), '[]') AS events,
        COALESCE((SELECT jsonb_agg(alert ORDER BY alert->>'createdAt') FROM alerts WHERE document_id=$1), '[]') AS alerts
      FROM documents WHERE id=$1`, [id, metadataOnly]);
    if (!rows[0]) throw new HttpError(404, "Document not found");
    return rows[0];
  }

  async alerts() {
    const { rows } = await this.pool.query<{ alert: Alert }>("SELECT alert FROM alerts");
    return rows.map(row => row.alert);
  }

  async edit<T>(id: string, update: (state: DocumentState) => T) {
    return this.transaction(async client => {
      const { rows } = await client.query<{ document: Document }>("SELECT document FROM documents WHERE id=$1 FOR UPDATE", [id]);
      if (!rows[0]) throw new HttpError(404, "Document not found");
      const document = rows[0].document;
      const existing = await client.query<{ alert: Alert }>("SELECT alert FROM alerts WHERE document_id=$1", [id]);
      const alerts = existing.rows.map(row => row.alert);
      const events: LifecycleEvent[] = [];
      const result = update({ document, alerts, events });
      await client.query("UPDATE documents SET document=$2 WHERE id=$1", [id, document]);
      for (const event of events) {
        await client.query("INSERT INTO document_events(document_id,event) VALUES($1,$2)", [id, event]);
      }
      for (const alert of alerts) {
        await client.query(
          "INSERT INTO alerts(id, document_id, alert) VALUES($1,$2,$3) ON CONFLICT(id) DO UPDATE SET alert=excluded.alert",
          [alert.id, id, alert],
        );
      }
      return result;
    });
  }

  close() {
    return this.pool.end();
  }
}
