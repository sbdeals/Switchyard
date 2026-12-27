import { expect, it, vi } from "vitest";
import { createAI } from "../src/ai.js";
import { Alerts } from "../src/alerts.js";
import { classify } from "../src/classifier.js";
import { HttpError } from "../src/http.js";
import { intake } from "../src/intake.js";
import { classificationSchema, transition } from "../src/model.js";
import { PostgresStore } from "../src/postgres.js";
import { MemoryStore } from "../src/store.js";
import { sendWebhook } from "../src/webhook.js";
import { Worker } from "../src/worker.js";

const file = { filename: "document.txt", contentBase64: "YQ==" };
const email = { sender: "Theo", subject: "Contract" };

it("rejects path components, control characters and device names in both intake formats", () => {
  for (const filename of [
    "..", ".", "/etc/passwd", "folder/item", String.raw`C:\docs\a.txt`, "C:a.txt", "\\\\server\\share",
    "a\0b", "x.txt\r\n", "／tmp", "folder＼item", "..%2fsecret", "bad%00.txt", " .CON.txt", "NUL", "Lpt¹.txt",
  ]) {
    const attachment = { ...file, filename };
    expect(() => intake("upload", attachment), filename).toThrow();
    expect(() => intake("email", { ...email, attachments: [attachment] }), filename).toThrow();
  }
  const { document } = intake("upload", { ...file, filename: "Résumé <>..!.txt" });
  expect(document.attachments[0].filename).toBe("Résumé ____.txt");
});

it("rejects control characters in labels and malformed attachment text before storage", () => {
  expect(() => intake("upload", { ...file, contentType: "text/plain\r\nX-Test: yes" })).toThrow();
  expect(() => intake("upload", { ...file, clientName: "Sam\nAmount: $100" })).toThrow();
  expect(() => intake("email", { ...email, sender: "Ada\n" })).toThrow();
  expect(() => intake("email", { ...email, attachments: [{ filename: "file", content: "\ud800" }] })).toThrow();
  expect(() => intake("email", { ...email, body: " ".repeat(500_001) })).toThrow();
});

it("checks array lengths before creating per-item errors and counts model fields before trimming", () => {
  const model = {
    documentType: "Contract", clientName: "Sam", requestedAction: "Review",
    missingItems: [], confidence: 0.7, summary: "Unsigned",
  };
  expect(classificationSchema.safeParse({ ...model, summary: " ".repeat(512) + "a" }).success).toBe(false);
  for (const parse of [
    () => intake("email", { ...email, attachments: Array(1000).fill(null) }),
    () => classificationSchema.parse({ ...model, missingItems: Array(1000).fill(null) }),
  ]) {
    expect(parse).toThrow(expect.objectContaining({
      issues: [expect.objectContaining({ code: "too_big" })],
    }));
  }
});

it("requires canonical base64 and one encoding with an accurate byte count", () => {
  for (const contentBase64 of ["", "AB==", "YS==", "YQ", "YQ==\n", "YQ==YQ==", "____", "éééé"]) {
    expect(() => intake("upload", { ...file, contentBase64 })).toThrow();
  }
  expect(() => intake("upload", { ...file, size: 0 })).toThrow(HttpError);
  expect(() => intake("upload", { ...file, content: "b" })).toThrow(HttpError);
  const attachment = { filename: "text.txt", content: "🎁" };
  const withSize = (size: number) => intake("email", { ...email, attachments: [{ ...attachment, size }] });
  expect(() => withSize(2)).toThrow(HttpError);
  expect(withSize(4).payload.attachments[0].contentBase64).toBe(Buffer.from("🎁").toString("base64"));
});

it("charges UTF-8, base64 and metadata against one decoded-byte budget", () => {
  const max = 10 * 1024 * 1024;
  const envelope = (size: number) => intake("email", {
    ...email, attachments: [
      { filename: "text", content: "é" }, { filename: "metadata", size }, { ...file, size: 1 },
    ],
  });
  expect(envelope(max - 3).document.attachments.map(a => a.size)).toEqual([2, max - 3, 1]);
  expect(() => envelope(max - 2)).toThrow(/10 MiB/);
  expect(() => envelope(max - 1)).toThrow(/10 MiB/);
});

it("keeps valid UTF-8 attachment text when the sampling limit divides a multibyte character", async () => {
  const content = "Signed by: Theo\n".padEnd(32_999, " ") + "🌎";
  const { document, payload } = intake("email", { ...email, attachments: [{ filename: "text", content }] });
  expect((await classify(createAI({}), document, payload)).missingItems).toEqual([]);
});

it("keeps model-supplied details out of alert and lifecycle history", async () => {
  const store = new MemoryStore();
  const { document } = await store.insert(intake("email", email));
  const secret = "Confidential document identifier";
  const worker = new Worker(store, {
    mode: "ollama", allowFallback: false,
    async chat() {
      return {
        documentType: "Contract", clientName: "Theo", requestedAction: "Review",
        missingItems: [secret], confidence: 0.98, summary: "Missing signature",
      };
    },
  }, new Alerts(store, {}));
  worker.enqueue(document.id);
  await worker.stop();
  const detail = await store.detail(document.id);
  expect(detail.document.classification?.missingItems).toEqual([secret]);
  expect(detail.alerts[0].kind).toBe("missing_info");
  expect(JSON.stringify([detail.events, detail.alerts])).not.toContain(secret);
});

it("rejects whitespace-only signing keys at startup and before posting", async () => {
  expect(() => new Alerts(new MemoryStore(), { ALERT_WEBHOOK_SECRET: " \t" })).toThrow(/ALERT_WEBHOOK_SECRET/);
  await expect(sendWebhook("http://127.0.0.1", {}, " ")).rejects.toThrow(/ALERT_WEBHOOK_SECRET/);
});

it("bounds memory intake and history without losing deduplication or pending work", async () => {
  const store = new MemoryStore(140 * 1024);
  const large = intake("upload", { ...file, contentBase64: Buffer.alloc(12 * 1024).toString("base64") });
  await expect(store.insert(large)).rejects.toMatchObject({ status: 507 });
  const first = intake("email", email);
  const next = intake("email", { ...email, subject: "Invoice" });
  await store.insert(first);
  await expect(store.insert(next)).rejects.toMatchObject({ status: 507 });
  expect((await store.insert(first)).deduplicated).toBe(true);
  await expect(store.edit(first.document.id, state => {
    transition(state, "classifying", "x".repeat(32 * 1024), new Date().toISOString());
  })).rejects.toMatchObject({ status: 507 });
  expect((await store.detail(first.document.id)).events).toHaveLength(1);
  const worker = new Worker(store, createAI({}), new Alerts(store, {}));
  worker.enqueue(first.document.id);
  await worker.stop();
  expect((await store.detail(first.document.id)).document.status).toBe("missing_info");
  expect((await store.insert(next)).deduplicated).toBe(false);
});

const pg = vi.hoisted(() => ({ query: vi.fn(), client: { query: vi.fn(), release: vi.fn() } }));
vi.mock("pg", () => ({
  Pool: class {
    on() {}
    query = pg.query;
    async connect() { return pg.client; }
    async end() {}
  },
}));

it.each([true, false])("discards PostgreSQL clients only on rollback failure (%s)", async rollbackFails => {
  vi.clearAllMocks();
  const store = await PostgresStore.open("test");
  await store.healthCheck();
  expect(pg.query).toHaveBeenLastCalledWith("SELECT 1");
  pg.client.query.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("insert failed"));
  if (rollbackFails) pg.client.query.mockRejectedValueOnce(new Error("rollback failed"));
  const key = "'-untrusted-'";
  await expect(store.insert(intake("email", email, key))).rejects.toThrow("insert failed");
  const [sql, params] = pg.client.query.mock.calls[1];
  expect(sql).not.toContain(key);
  expect(params[2]).toBe(key);
  expect(pg.client.query).toHaveBeenLastCalledWith("ROLLBACK");
  expect(pg.client.release).toHaveBeenCalledWith(rollbackFails);
  await store.close();
});
