import { randomUUID } from "node:crypto";
import { z } from "zod";
import { HttpError } from "./http.js";

export const statuses = ["received", "classifying", "in_review", "missing_info", "completed", "error"] as const;
export type Status = typeof statuses[number];

export const documentTypes = ["W-2", "1099", "Invoice", "Bank Statement", "Contract", "Engagement Letter", "Other"] as const;
const field = z.string().max(512, { abort: true }).regex(/^[^\u0000\ud800-\udfff]*$/u).trim().min(1);
export const classificationSchema = z.strictObject({
  documentType: z.enum(documentTypes),
  clientName: field,
  requestedAction: field,
  missingItems: z.array(z.unknown()).max(30).pipe(z.array(field)),
  confidence: z.number().min(0).max(1),
  summary: field,
});
export type Classification = z.infer<typeof classificationSchema>;

export interface Attachment {
  filename: string;
  size: number;
  contentType: string;
}

export interface Payload {
  body: string;
  attachments: (Attachment & { contentBase64?: string })[];
}

export interface Document {
  id: string;
  source: "upload" | "email";
  sender: string;
  subject: string;
  attachments: Attachment[];
  contentHash: string;
  status: Status;
  receivedAt: string;
  updatedAt: string;
  classification: Classification | null;
  classificationMs: number | null;
  error: string | null;
  activeAlerts: number;
}

export interface LifecycleEvent {
  status: Status;
  message: string;
  createdAt: string;
}

export interface Alert {
  id: string;
  documentId: string;
  kind: "stalled" | "missing_info" | "error";
  message: string;
  createdAt: string;
  acknowledgedAt: string | null;
  resolvedAt: string | null;
  deliveredAt: string | null;
  nextAttemptAt: string | null;
}

export interface DocumentState {
  document: Document;
  events: LifecycleEvent[];
  alerts: Alert[];
}

export function active(alert: Alert) {
  return !alert.acknowledgedAt && !alert.resolvedAt;
}

// Acknowledgement suppresses repeat alerts until the document changes stage.
export function raise(state: DocumentState, kind: Alert["kind"], message: string, now: string) {
  if (state.alerts.some(a => a.kind === kind && !a.resolvedAt)) return;
  state.alerts.push({
    id: randomUUID(), documentId: state.document.id, kind, message, createdAt: now,
    acknowledgedAt: null, resolvedAt: null, deliveredAt: null, nextAttemptAt: null,
  });
  state.document.activeAlerts++;
}

const transitions: Record<Status, Status[]> = {
  received: ["classifying"],
  classifying: ["in_review", "missing_info", "error", "received"],
  missing_info: ["received", "completed", "in_review"],
  in_review: ["completed", "missing_info"],
  error: ["received"],
  completed: [],
};

export function transition(state: DocumentState, status: Status, message: string, now: string) {
  const { document } = state;
  if (!transitions[document.status].includes(status)) {
    throw new HttpError(409, "Invalid transition from " + document.status + " to " + status);
  }
  for (const alert of state.alerts) alert.resolvedAt ??= now;
  document.activeAlerts = 0;
  document.status = status;
  document.updatedAt = now;
  document.error = status === "error" ? message : null;
  if (status === "received") {
    document.classification = null;
    document.classificationMs = null;
  }
  state.events.push({ status, message, createdAt: now });
  if (status === "missing_info" || status === "error") raise(state, status, message, now);
}
