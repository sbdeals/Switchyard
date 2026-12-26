import { createHash, createHmac, randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTracker } from "../src/server.js";
import { createAI } from "../src/ai.js";
import { Alerts } from "../src/alerts.js";
import { intake, simulate as sample } from "../src/intake.js";
import { transition } from "../src/model.js";
import { MemoryStore, type DocumentStore } from "../src/store.js";
import { PostgresStore } from "../src/postgres.js";
import { Worker } from "../src/worker.js";
import type { Alert, Document, DocumentState, Payload, Status } from "../src/model.js";

const token = "tester";
const fixtures: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of fixtures.splice(0).reverse()) await close();
});

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

// A test database is opt-in. Always use a fresh schema, including when running
// against an existing test cluster. Never access the regular DATABASE_URL.
async function isolatedDatabase(connectionString: string) {
  const client = new Client({ connectionString });
  await client.connect();
  const schema = "tracker_" + randomUUID().replaceAll("-", "");
  fixtures.push(async () => {
    try {
      await client.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    } finally {
      await client.end();
    }
  });
  await client.query("CREATE SCHEMA " + schema);
  const url = new URL(connectionString);
  url.searchParams.set("options", "-c search_path=" + schema);
  return url.href;
}

type Request = { path: string; headers: IncomingHttpHeaders; body: string };
async function endpoint(reply: (request: Request) => unknown) {
  const calls: Request[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = { path: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString() };
    calls.push(request);
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(reply(request)));
  });
  fixtures.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  return { url: await listen(server), calls };
}

interface Options {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  status?: number;
}

async function boot(env: NodeJS.ProcessEnv) {
  const app = await createTracker({ API_TOKEN: token, ...env });
  fixtures.push(app.close);
  const url = await listen(app.server);

  async function api<T = unknown>(path: string, { body, headers, method, status = 200 }: Options = {}) {
    const response = await fetch(url + "/api" + path, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: { authorization: "Bearer " + token, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    expect(response.status, path + " HTTP response").toBe(status);
    return result as T;
  }
  async function waitFor(id: string, status: Status) {
    return vi.waitFor(async () => {
      const detail = await api<DocumentState>("/documents/" + id);
      expect(detail.document.status).toBe(status);
      return detail;
    }, { timeout: 3000, interval: 15 });
  }
  async function simulate(type: string) {
    return (await api<{ document: Document }>("/simulate/email", { body: { type }, status: 202 })).document;
  }
  return { url, api, simulate, waitFor, close: app.close };
}

const signature = (secret: string, body: string) => "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
const modes = process.env.TEST_DATABASE_URL ? ["memory", "postgres"] : ["memory"];
describe.each(modes)("%s HTTP API", mode => {
  async function start(extra: NodeJS.ProcessEnv = {}) {
    const DATABASE_URL = mode === "postgres" ? await isolatedDatabase(process.env.TEST_DATABASE_URL!) : undefined;
    return boot({ DATABASE_URL, ...extra });
  }

  it("deduplicates simultaneous first deliveries, preserves ordered events and recovers interrupted work", async () => {
    const url = mode === "postgres" ? await isolatedDatabase(process.env.TEST_DATABASE_URL!) : undefined;
    let store: DocumentStore = url ? await PostgresStore.open(url) : new MemoryStore();
    fixtures.push(() => store.close());
    const attempts = await Promise.all(Array.from({ length: 8 }, () => store.insert(intake("email", sample({ type: "W-2" })))));
    expect(attempts.filter(attempt => !attempt.deduplicated)).toHaveLength(1);
    const id = attempts[0].document.id;
    expect(attempts.every(attempt => attempt.document.id === id)).toBe(true);
    const alerts = new Alerts(store, { SLA_STALLED_MINUTES: "0" });
    expect(await alerts.sweep()).toMatchObject({ created: 1 });
    await store.edit(id, state => transition(state, "classifying", "Interrupted", new Date().toISOString()));
    expect(await alerts.sweep()).toMatchObject({ created: 1 });
    if (url) {
      await store.close();
      store = await PostgresStore.open(url);
    }
    const worker = new Worker(store, createAI({}), new Alerts(store, {}));
    fixtures.push(() => worker.stop());
    await worker.recover();
    await vi.waitFor(async () => {
      const detail = await store.detail(id);
      expect(detail.events.map(e => e.status)).toEqual(["received", "classifying", "received", "classifying", "in_review"]);
      expect(detail.alerts).toHaveLength(2);
      expect(detail.alerts.every(a => !!a.resolvedAt)).toBe(true);
      expect(detail.document.activeAlerts).toBe(0);
    });
  });

  it("serves an offline dashboard and health while requiring API credentials", async () => {
    const { url, api } = await start();
    const dashboard = await (await fetch(url)).text();
    for (const text of ["Inbound Document Tracker", "Manual Upload", "Simulate Inbound Email", "Document Flow Timeline"]) {
      expect(dashboard).toContain(text);
    }
    expect(dashboard).not.toMatch(/(?:src|href)=["']https?:/);
    for (const path of ["/style.css", "/app.js"]) expect((await fetch(url + path)).status).toBe(200);
    expect(await (await fetch(url + "/health")).json()).toEqual({ ok: true });
    expect(await api("/status")).toEqual({
      ok: true, aiMode: "fallback", storageMode: mode, queueDepth: 0, activeAlerts: 0,
    });
    expect((await fetch(url + "/api/documents")).status).toBe(401);
    await api("/simulate/email", { body: {}, headers: { authorization: "Bearer invalid" }, status: 401 });
    expect((await fetch(url + "/api/documents", { headers: { "x-api-key": token } })).status).toBe(200);
    await api("/documents/not-found", { status: 404 });
    await api("/alerts/invalid/acknowledge", { method: "POST", status: 404 });
    await api("/documents?status=bogus", { status: 400 });
  });

  it("verifies signed email and deduplicates normalized or concurrent deliveries", async () => {
    const secret = "mail key";
    const { api, waitFor } = await start({ WEBHOOK_SECRET: secret });
    const email = {
      sender: "sender@example.test", subject: "Invoice #1837", body: "Client: Ada\r\nDue date: 2026-01-01",
      attachments: [{ filename: "invoice.txt", contentType: "text/plain", content: "Total: $345" }],
    };
    await api("/webhooks/email", { body: email, status: 401 });
    await api("/webhooks/email", { body: email, headers: { "x-webhook-signature": "invalid" }, status: 401 });
    const signed = (body: unknown, key: string, status = 200) => api<{ document: Document; deduplicated: boolean }>(
      "/webhooks/email", {
        body, headers: { "x-webhook-signature": signature(secret, JSON.stringify(body)), "idempotency-key": key }, status,
      },
    );
    const { document, deduplicated } = await signed(email, "original", 202);
    expect(document.status).toBe("received");
    expect(deduplicated).toBe(false);
    expect(document.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(document.attachments[0].filename).toBe("invoice.txt");
    const copies = await Promise.all([
      signed({ ...email, sender: "SENDER@example.test", body: email.body.replace("\r\n", "\n") }, "another"),
      signed({ ...email, subject: "Changed subject" }, "original"),
      signed(email, "original"),
    ]);
    for (const result of copies) expect(result).toMatchObject({ deduplicated: true, document: { id: document.id } });
    const detail = await waitFor(document.id, "in_review");
    expect(detail.document.classification).toMatchObject({ documentType: "Invoice", clientName: "Ada", missingItems: [] });
    expect(detail.events.map(e => e.status)).toEqual(["received", "classifying", "in_review"]);
    expect(detail.events.every(e => Number.isFinite(Date.parse(e.createdAt)))).toBe(true);
    expect((await api<{ documents: Document[] }>("/documents")).documents).toHaveLength(1);
  });

  it("hashes decoded upload bytes, sanitizes filenames, and returns content only in full detail", async () => {
    const { api, waitFor } = await start();
    const text = "Tax year: 2025\nSSN last 4: 1234";
    const contentBase64 = Buffer.from(text).toString("base64");
    const body = { filename: "W-2?.txt", clientName: "Jess", contentBase64 };
    const { document } = await api<{ document: Document }>("/documents", { body, status: 202 });
    expect(document.contentHash).toBe(createHash("sha256").update(text).digest("hex"));
    expect(document.attachments).toEqual([{ filename: "W-2_.txt", size: Buffer.byteLength(text), contentType: "application/octet-stream" }]);
    expect((await waitFor(document.id, "in_review")).document.classification).toMatchObject({ clientName: "Jess", documentType: "W-2" });
    const full = await api<{ document: Payload }>("/documents/" + document.id);
    expect(full.document.attachments[0].contentBase64).toBe(contentBase64);
    const light = await api<{ document: Payload }>("/documents/" + document.id + "?metadataOnly=true");
    expect(light.document.attachments[0]).not.toHaveProperty("contentBase64");
    expect(await api("/documents", { body: { ...body, filename: "renamed.txt" } }))
      .toMatchObject({ document: { id: document.id }, deduplicated: true });
  });

  it("rejects traversal instead of silently discarding path components", async () => {
    const { api } = await start();
    await api("/documents", { body: { filename: "../private\\..\\W-2.txt", contentBase64: "YQ==" }, status: 400 });
    const attachments = [{ filename: "../../invoice.txt", content: "Total: $345" }];
    await api("/webhooks/email", { body: { sender: "Theo", subject: "Invoice", attachments }, status: 400 });
    expect(await api("/documents")).toEqual({ documents: [] });
  });

  it("preserves SQL metacharacters as data in document fields and idempotency keys", async () => {
    const { api, waitFor } = await start();
    const text = "O'Brien'); SELECT 'literal'; --";
    const headers = { "idempotency-key": text };
    const body = { sender: text, subject: "Invoice", body: text };
    const { document } = await api<{ document: Document }>("/webhooks/email", { headers, body, status: 202 });
    expect((await waitFor(document.id, "missing_info")).document).toMatchObject(body);
    expect(await api("/webhooks/email", { headers, body: { ...body, sender: "Other" } }))
      .toMatchObject({ deduplicated: true, document: { id: document.id } });
  });

  it("rejects invalid base64 and enforces the 10 MiB aggregate limit", async () => {
    const { api } = await start();
    const filename = "receipt.txt";
    await api("/documents", { body: { filename, contentBase64: "@bad!" }, status: 400 });
    const max = 10 * 1024 * 1024;
    const contentBase64 = Buffer.alloc(max + 1, 65).toString("base64");
    await api("/documents", { body: { filename, contentBase64 }, status: 413 });
    const attachments = [{ filename, size: max }, { filename, size: 1 }];
    await api("/webhooks/email", { body: { sender: "Theo", subject: "Test", attachments }, status: 413 });
    expect(await api("/documents")).toEqual({ documents: [] });
  });

  it("classifies all samples and filters by stage, client, alerts and free text", async () => {
    const { simulate, waitFor, api } = await start();
    for (const type of ["W-2", "1099", "Engagement Letter", "Invoice"]) {
      const { id } = await simulate(type);
      const { document } = await waitFor(id, type === "1099" ? "missing_info" : "in_review");
      expect(document.classification?.documentType).toBe(type);
    }
    const expected = { documents: [expect.objectContaining({ subject: expect.stringContaining("1099"), activeAlerts: 1 })] };
    for (const query of ["client=ARBOR", "q=1099", "status=missing_info", "alertOnly=true"]) {
      expect(await api("/documents?" + query)).toEqual(expected);
    }
    expect(await api("/documents?status=in_review&alertOnly=true")).toEqual({ documents: [] });
    expect(await api("/stats")).toEqual(expect.objectContaining({
      pipeline: { received: 0, classifying: 0, in_review: 3, missing_info: 1, completed: 0, error: 0 },
      averageClassificationMs: expect.any(Number), activeAlerts: 1, queueDepth: 0,
    }));
  });

  it("limits retries and operator transitions, resolves alerts and keeps history in order", async () => {
    const { simulate, api, waitFor } = await start();
    const { id } = await simulate("1099");
    const path = "/documents/" + id;
    const missing = await waitFor(id, "missing_info");
    expect(missing.document.classification?.missingItems).toEqual(["Missing tax year", "Missing EIN/SSN last 4"]);
    await api(path + "/retry", { method: "POST", status: 202 });
    const retried = await waitFor(id, "missing_info");
    expect(retried.alerts).toHaveLength(2);
    expect(retried.alerts.filter(a => !a.resolvedAt)).toHaveLength(1);
    const change = (status: string, code = 200) => api(path + "/status", { method: "PATCH", body: { status }, status: code });
    await change("in_review");
    await api(path + "/retry", { method: "POST", status: 409 });
    await change("missing_info");
    await change("completed");
    await change("in_review", 409);
    await change("classifying", 400);
    const final = await api<DocumentState>(path);
    expect(final.events.map(e => e.status)).toEqual([
      "received", "classifying", "missing_info", "received", "classifying", "missing_info",
      "in_review", "missing_info", "completed",
    ]);
    expect(final.document.activeAlerts).toBe(0);
    expect(final.alerts.every(a => !!a.resolvedAt)).toBe(true);
  });

  it("deduplicates concurrent SLA sweeps, signs webhook delivery, and honors acknowledgement", async () => {
    const hook = await endpoint(() => ({ ok: true }));
    const secret = "outbound";
    const { simulate, api, waitFor } = await start({
      SLA_STALLED_MINUTES: "0", ALERT_WEBHOOK_URL: hook.url, ALERT_WEBHOOK_SECRET: secret,
    });
    const { id } = await simulate("Invoice");
    await waitFor(id, "in_review");
    const sweep = () => api("/alerts/sweep", { method: "POST" });
    await Promise.all([sweep(), sweep(), sweep()]);
    const { alerts } = await api<{ alerts: Alert[] }>("/alerts");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ documentId: id, kind: "stalled", deliveredAt: expect.any(String) });
    const call = hook.calls[0];
    expect(call.headers["x-webhook-signature"]).toBe(signature(secret, call.body));
    expect(JSON.parse(call.body)).toEqual({ id: alerts[0].id, kind: "stalled", documentId: id, createdAt: alerts[0].createdAt });
    const ack = () => api("/alerts/" + alerts[0].id + "/acknowledge", { method: "POST" });
    expect(await ack()).toEqual(await ack());
    expect(await sweep()).toEqual({ created: 0, scanned: 1, activeAlerts: 0 });
    expect(hook.calls).toHaveLength(1);
    expect(await api("/stats")).toMatchObject({ alertCounts: { total: 1, active: 0, acknowledged: 1 } });
  });

  const fields = {
    documentType: "Contract", clientName: "Model result", requestedAction: "Review terms",
    missingItems: [] as string[], confidence: 0.88, summary: "Terms received.",
  };

  it.each(["ollama", "openai"])("uses the %s chat protocol and validates extracted fields", async provider => {
    const openai = provider === "openai";
    const result = { ...fields, missingItems: openai ? ["Missing signature"] : [] };
    const message = { content: JSON.stringify(result) };
    const model = await endpoint(() => openai ? { choices: [{ message }] } : { message });
    const { simulate, waitFor } = await start({
      SWITCHYARD_AI_BASE_URL: model.url + (openai ? "/v1" : ""),
      SWITCHYARD_AI_MODEL: "unit-model",
    });
    const { id } = await simulate("Invoice");
    const detail = await waitFor(id, openai ? "missing_info" : "in_review");
    expect(detail.document.classification).toEqual(result);
    expect(detail.alerts).toHaveLength(openai ? 1 : 0);
    expect(model.calls[0].path).toBe(openai ? "/v1/chat/completions" : "/api/chat");
    expect(JSON.parse(model.calls[0].body)).toMatchObject({ model: "unit-model", stream: false });
    expect(model.calls[0].body).toContain("Birch Studio");
  });

  it("records invalid AI output as an error and allows recovery by retry", async () => {
    let valid = false;
    const model = await endpoint(() => ({ message: { content: JSON.stringify(valid ? fields : { ...fields, confidence: 8 }) } }));
    const { simulate, api, waitFor } = await start({ SWITCHYARD_AI_BASE_URL: model.url });
    const { id } = await simulate("Invoice");
    const failed = await waitFor(id, "error");
    expect(failed.document.error).toMatch(/invalid fields/);
    expect(failed.alerts).toMatchObject([{ kind: "error", resolvedAt: null }]);
    expect(await api("/alerts/sweep", { method: "POST" })).toMatchObject({ created: 0 });
    valid = true;
    await api("/documents/" + id + "/retry", { method: "POST", status: 202 });
    const recovered = await waitFor(id, "in_review");
    expect(recovered.document.error).toBeNull();
    expect(recovered.document.classification).toEqual(fields);
    expect(recovered.alerts[0].resolvedAt).toBeTruthy();
  });

  it("uses the deterministic parser after a model error only when enabled", async () => {
    const model = await endpoint(() => ({ message: { content: "malformed" } }));
    const { simulate, waitFor } = await start({ SWITCHYARD_AI_BASE_URL: model.url, AI_FALLBACK: "true" });
    const { id } = await simulate("W-2");
    expect((await waitFor(id, "in_review")).document.classification?.documentType).toBe("W-2");
    expect(model.calls).toHaveLength(1);
  });
});
