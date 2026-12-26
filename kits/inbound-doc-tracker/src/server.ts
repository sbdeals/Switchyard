import { z } from "zod";
import { createAI } from "./ai.js";
import { Alerts } from "./alerts.js";
import { createHttpServer, HttpError, resolveToken, type Context } from "./http.js";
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
    await worker.recover();

    async function receive(ctx: Context, source: Document["source"], sample = false) {
      const input = await ctx.json(sample ? 1024 : maxJsonBytes);
      const key = ctx.req.headers["idempotency-key"] as string | undefined;
      const result = await store.insert(intake(source, sample ? simulate(input) : input, key));
      if (!result.deduplicated) {
        ctx.res.statusCode = 202;
        worker.enqueue(result.document.id);
      }
      return result;
    }

    const server = createHttpServer({
      token, webhookSecret: env.WEBHOOK_SECRET,
      async health() {
        const { queueDepth, activeAlerts } = await store.summary();
        return { ok: true, storageMode: store.mode, aiMode: ai.mode, queueDepth, activeAlerts };
      },
      routes: {
        "POST /api/webhooks/email": ctx => receive(ctx, "email"),
        "POST /api/documents": ctx => receive(ctx, "upload"),
        "POST /api/simulate/email": ctx => receive(ctx, "email", true),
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
        "PATCH /api/documents/:id/status": async ({ params, json }) => {
          const { status } = z.strictObject({ status: z.enum(["completed", "missing_info", "in_review"]) }).parse(await json());
          const { document, alert } = await store.edit(params.id, state => {
            if (!["in_review", "missing_info"].includes(state.document.status))
              throw new HttpError(409, "Document not ready for review");
            transition(state, status, "Operator changed status to " + status.replace("_", " "), new Date().toISOString());
            return { document: state.document, alert: state.alerts.find(active) };
          });
          await alerts.deliver(alert);
          return { document };
        },
        "GET /api/alerts": async () => ({
          alerts: (await store.alerts()).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
        }),
        "POST /api/alerts/:id/acknowledge": async ({ params }) => ({ alert: await alerts.acknowledge(params.id) }),
        "POST /api/alerts/sweep": () => alerts.sweep(),
        "GET /api/stats": () => store.summary(),
      },
    });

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
