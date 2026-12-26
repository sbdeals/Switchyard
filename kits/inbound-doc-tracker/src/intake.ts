import { createHash, randomUUID, type Hash } from "node:crypto";
import { z } from "zod";
import { HttpError } from "./http.js";
import type { Document, Payload } from "./model.js";

export const maxJsonBytes = 15 * 1024 * 1024;
const maxFilesBytes = 10 * 1024 * 1024;
const body = z.string().max(500_000, { abort: true }).regex(/^[^\u0000\ud800-\udfff]*$/u).trim().default("");
const label = z.string().max(512, { abort: true })
  .regex(/^[^\u0000-\u001f\u007f-\u009f\u2028\u2029\ud800-\udfff]*$/u).trim().min(1);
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
  body,
  // Gate length before running object validation on each element.
  attachments: z.array(z.unknown()).max(32).pipe(z.array(z.strictObject(attachmentFields))).default([]),
});
const uploadSchema = z.strictObject({
  ...attachmentFields,
  contentBase64: z.string().min(1),
  subject: label.optional(),
  clientName: label.optional(),
  body,
});

function sanitizeFilename(input: string) {
  // Reject paths after normalization, including full-width separators and
  // Windows drive-relative names. Never reinterpret an unsafe path as a leaf.
  const normalized = input.normalize("NFKC").trim();
  if (/[/\\]|^[a-z]:|%(?:00|2f|5c)/i.test(normalized)) throw new HttpError(400, "Invalid filename");
  const name = normalized
    .replace(/[^\p{L}\p{N} ._-]/gu, "_").replace(/\.{2,}/g, "_")
    .replace(/^[. ]+/, "").slice(0, 180).replace(/[\ud800-\udbff]$/u, "").replace(/[. ]+$/, "");
  if (!name || /^[. ]+$/.test(normalized) || /^(?:con|prn|aux|nul|com\d|lpt\d) *(?:\.|$)/i.test(name)) {
    throw new HttpError(400, "Invalid filename");
  }
  return name;
}

function files(input: z.infer<typeof emailSchema>["attachments"], uploadHash?: Hash) {
  let total = 0;
  function reserve(bytes: number) {
    if (bytes > maxFilesBytes - total) throw new HttpError(413, "Attachments exceed 10 MiB");
    total += bytes;
  }
  return input.map(({ filename, contentType, content, contentBase64, size }) => {
    filename = sanitizeFilename(filename);
    let bytes = size ?? 0;
    if (content !== undefined) {
      if (contentBase64 !== undefined) throw new HttpError(400, "Supply one content encoding");
      if (/[\ud800-\udfff]/u.test(content)) throw new HttpError(400, "Invalid attachment text");
      bytes = Buffer.byteLength(content);
      reserve(bytes);
      contentBase64 = Buffer.from(content).toString("base64");
    } else if (contentBase64 !== undefined) {
      // Check the exact decoded budget before allocation. Node's permissive
      // decoder accepts ignored characters and noncanonical padding, so also
      // require a byte-for-byte round trip.
      if (contentBase64.length % 4) throw new HttpError(400, "Invalid base64");
      const padding = contentBase64.endsWith("==") ? 2 : contentBase64.endsWith("=") ? 1 : 0;
      bytes = contentBase64.length / 4 * 3 - padding;
      reserve(bytes);
      const decoded = Buffer.from(contentBase64, "base64");
      if (decoded.length !== bytes || decoded.toString("base64") !== contentBase64) throw new HttpError(400, "Invalid base64");
      uploadHash?.update(decoded);
    } else reserve(bytes);
    if (size !== undefined && bytes !== size) throw new HttpError(400, "Attachment size mismatch");
    return { filename, contentType, size: bytes, contentBase64 };
  });
}

export function intake(source: Document["source"], input: unknown, key?: string) {
  let payload: Payload;
  let sender: string;
  let subject: string;
  const hash = createHash("sha256");
  if (source === "upload") {
    const upload = uploadSchema.parse(input);
    const attachments = files([upload], hash);
    sender = "Manual upload";
    subject = upload.subject ?? attachments[0].filename;
    const body = upload.clientName ? "Client: " + upload.clientName + "\n" + upload.body : upload.body;
    payload = { body, attachments };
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
