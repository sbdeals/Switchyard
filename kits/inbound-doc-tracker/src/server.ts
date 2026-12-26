import { z } from "zod";
import { createAI } from "./ai.js";
import { Alerts } from "./alerts.js";
import { createHttpServer, HttpError, jsonRoute, resolveToken, type Context } from "./http.js";
import { intake, maxJsonBytes, simulate } from "./intake.js";
import { active, statuses, transition, type Document } from "./model.js";
import { PostgresStore } from "./postgres.js";
import { MemoryStore, type DocumentStore } from "./store.js";
import { Worker } from "./worker.js";

function filter(documents: Document[], query: URLSearchParams) {
  const status = query.get("status");
  if (status) z.enum(statuses).parse(status);
  const client = query.get("client")?.trim().toLowerCase();
  const q = query.get("q")?.trim().toLowerCase();
  return documents.filter(doc => {
    if (status && doc.status !== status) return false;
    if (query.get("alertOnly") === "true" && !doc.activeAlerts) return false;
    const fields = doc.classification;
    if (client && !fields?.clientName.toLowerCase().includes(client)) return false;
    if (!q) return true;
    return [doc.id, doc.sender, doc.subject, ...doc.attachments.map(a => a.filename),
      fields?.documentType, fields?.clientName, fields?.summary, fields?.requestedAction]
      .some(text => text?.toLowerCase().includes(q));
  });
}

async function openStore(env: NodeJS.ProcessEnv): Promise<DocumentStore> {
  const mode = env.STORAGE_MODE || (env.DATABASE_URL ? "postgres" : "memory");
  if (mode === "memory") return new MemoryStore();
  if (mode !== "postgres") throw new Error("STORAGE_MODE must be postgres or memory");
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL required for Postgres");
  return PostgresStore.open(env.DATABASE_URL);
}

export async function createTracker(env: NodeJS.ProcessEnv) {
  const token = resolveToken(env);
  const ai = createAI(env);
  const store = await openStore(env);
  try {
    const alerts = new Alerts(store, env);
    const worker = new Worker(store, ai, alerts);

    async function receive(ctx: Context, source: Document["source"], sample = false) {
      const input = ctx.body;
      const key = ctx.req.headersDistinct["idempotency-key"]?.[0];
      const result = await store.insert(intake(source, sample ? simulate(input) : input, key));
      if (!result.deduplicated) {
        ctx.res.statusCode = 202;
        worker.enqueue(result.document.id);
      }
      return result;
    }

    const server = createHttpServer({
      token, webhookSecret: env.WEBHOOK_SECRET,
      health: () => store.healthCheck(),
      routes: {
        "GET /api/status": async () => {
          const { queueDepth, activeAlerts } = await store.summary();
          return { ok: true, storageMode: store.mode, aiMode: ai.mode, queueDepth, activeAlerts };
        },
        "POST /api/webhooks/email": jsonRoute(maxJsonBytes, ctx => receive(ctx, "email")),
        "POST /api/documents": jsonRoute(maxJsonBytes, ctx => receive(ctx, "upload")),
        "POST /api/simulate/email": jsonRoute(1024, ctx => receive(ctx, "email", true)),
        "GET /api/documents": async ({ query }) => ({ documents: filter(await store.list(), query) }),
        "GET /api/documents/:id": async ({ params, query }) => {
          const { document, events, payload, alerts } = await store.detail(params.id, query.get("metadataOnly") === "true");
          return { document: { ...document, ...payload }, events, alerts };
        },
        "POST /api/documents/:id/retry": async ({ params, res }) => {
          const document = await store.edit(params.id, state => {
            if (!["error", "missing_info"].includes(state.document.status))
              throw new HttpError(409, "Only error and missing_info documents can be retried");
            transition(state, "received", "Operator requested retry", new Date().toISOString());
            return state.document;
          });
          worker.enqueue(document.id);
          res.statusCode = 202;
          return { document };
        },
        "PATCH /api/documents/:id/status": jsonRoute(1024, async ({ params, body }) => {
          const { status } = z.strictObject({ status: z.enum(["completed", "missing_info", "in_review"]) }).parse(body);
          const { document, alert } = await store.edit(params.id, state => {
            if (!["in_review", "missing_info"].includes(state.document.status))
              throw new HttpError(409, "Document not ready for review");
            transition(state, status, "Operator changed status to " + status.replace("_", " "), new Date().toISOString());
            return { document: state.document, alert: state.alerts.find(active) };
          });
          await alerts.deliver(alert);
          return { document };
        }),
        "GET /api/alerts": async () => ({
          alerts: (await store.alerts()).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
        }),
        "POST /api/alerts/:id/acknowledge": async ({ params }) => ({ alert: await alerts.acknowledge(params.id) }),
        "POST /api/alerts/sweep": () => alerts.sweep(),
        "GET /api/stats": () => store.summary(),
      },
    });

    await worker.recover();
    let maintenance: Promise<void> | undefined;
    const timer = setInterval(() => {
      if (!maintenance) {
        maintenance = worker.recover().then(() => alerts.sweep())
          .then(() => {}, () => console.error("Document maintenance failed. Retrying in one minute."))
          .finally(() => { maintenance = undefined; });
      }
    }, 60_000).unref();

    async function close() {
      clearInterval(timer);
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      await maintenance;
      await worker.stop();
      await store.close();
    }
    return { server, close };
  } catch (error) {
    await store.close();
    throw error;
  }
}
