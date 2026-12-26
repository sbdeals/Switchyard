import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { HttpError } from "./http.js";
import type { Document, Payload } from "./model.js";

export const maxJsonBytes = 15 * 1024 * 1024;
const maxFilesBytes = 10 * 1024 * 1024;
const text = z.string().regex(/^[^\u0000\ud800-\udfff]*$/u).trim();
const label = text.min(1).max(512);
const attachmentFields = {
  filename: label,
  contentType: label.default("application/octet-stream"),
  contentBase64: z.string().optional(),
  content: z.string().optional(),
  size: z.number().int().nonnegative().optional(),
};
const emailSchema = z.strictObject({
  sender: label,
  subject: label,
  body: text.max(500_000).default(""),
  attachments: z.array(z.strictObject(attachmentFields)).max(32).default([]),
});
const uploadSchema = z.strictObject({
  ...attachmentFields,
  contentBase64: z.string().min(1),
  subject: label.optional(),
  clientName: label.optional(),
  body: text.max(500_000).default(""),
});

function sanitizeFilename(input: string) {
  const name = input.normalize("NFKC").split(/[/\\]/).pop()!
    .replace(/[^\p{L}\p{N} ._-]/gu, "_").replace(/\.{2,}/g, "_")
    .replace(/^[. ]+|[. ]+$/g, "").slice(0, 180).replace(/[\ud800-\udbff]$/u, "");
  return name || "attachment";
}

function files(input: z.infer<typeof emailSchema>["attachments"]) {
  let total = 0;
  return input.map(({ filename, contentType, content, contentBase64, size }) => {
    if (content !== undefined) {
      if (contentBase64 !== undefined) throw new HttpError(400, "Supply one content encoding");
      contentBase64 = Buffer.from(content).toString("base64");
    }
    if (contentBase64 !== undefined) {
      const bytes = Buffer.from(contentBase64, "base64");
      if (bytes.toString("base64") !== contentBase64) throw new HttpError(400, "Invalid base64");
      if (size !== undefined && bytes.length !== size) throw new HttpError(400, "Attachment size mismatch");
      size = bytes.length;
    }
    total += size ?? 0;
    if (total > maxFilesBytes) throw new HttpError(413, "Attachments exceed 10 MiB");
    return { filename: sanitizeFilename(filename), contentType, size: size ?? 0, contentBase64 };
  });
}

export function intake(source: Document["source"], input: unknown, key?: string) {
  let payload: Payload;
  let sender: string;
  let subject: string;
  const hash = createHash("sha256");
  if (source === "upload") {
    const upload = uploadSchema.parse(input);
    const attachments = files([upload]);
    sender = "Manual upload";
    subject = upload.subject ?? attachments[0].filename;
    const body = upload.clientName ? "Client: " + upload.clientName + "\n" + upload.body : upload.body;
    payload = { body, attachments };
    hash.update(upload.contentBase64, "base64");
  } else {
    const email = emailSchema.parse(input);
    sender = email.sender;
    subject = email.subject;
    payload = { body: email.body.replace(/\r\n?/g, "\n"), attachments: files(email.attachments) };
    hash.update(JSON.stringify({ sender: sender.toLowerCase(), subject, ...payload }));
  }

  const now = new Date().toISOString();
  const document: Document = {
    id: randomUUID(), source, sender, subject, contentHash: hash.digest("hex"),
    attachments: payload.attachments.map(({ filename, size, contentType }) => ({ filename, size, contentType })),
    status: "received", receivedAt: now, updatedAt: now,
    classification: null, classificationMs: null, error: null, activeAlerts: 0,
  };
  return {
    document, payload,
    idempotencyKey: key === undefined ? document.contentHash : label.parse(key),
    event: { status: document.status, message: source === "email" ? "Email received" : "File uploaded", createdAt: now },
  };
}

const samples = {
  "W-2": ["Riley Brooks", "Tax year: 2025\nSSN last 4: 1234"],
  "1099": ["Arbor Design", "Please prepare this filing. Missing tax year and EIN."],
  "Invoice": ["Birch Studio", "Amount: $895.00\nDue date: 2026-02-05"],
  "Engagement Letter": ["Cobalt Works", "Signed by: Avery Green"],
};
export function simulate(input: unknown) {
  const { type } = z.strictObject({ type: z.enum(["W-2", "1099", "Invoice", "Engagement Letter"]) }).parse(input);
  const [client, details] = samples[type];
  return {
    sender: client + " <intake@example.test>",
    subject: type + " for " + client,
    body: "Client: " + client + "\n" + details,
    attachments: [{ filename: type + ".txt", contentType: "text/plain", content: details }],
  };
}
