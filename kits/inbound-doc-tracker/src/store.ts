import type { intake } from "./intake.js";
import { statuses, type Alert, type Document, type DocumentState, type Payload, type Status } from "./model.js";
import { HttpError } from "./http.js";

export type Intake = ReturnType<typeof intake>;
export type Detail = DocumentState & { payload: Payload };

export function emptyPipeline() {
  return Object.fromEntries(statuses.map(s => [s, 0])) as Record<Status, number>;
}

export interface Summary {
  pipeline: Record<Status, number>;
  activeAlerts: number;
  queueDepth: number;
  averageClassificationMs: number;
  alertCounts: { total: number; active: number; acknowledged: number; resolved: number };
}

// edit locks one document, including its alerts, and appends new events atomically.
// The callback is synchronous so a slow model or webhook never holds a lock.
export interface DocumentStore {
  readonly mode: "memory" | "postgres";
  healthCheck(): Promise<void>;
  insert(input: Intake): Promise<{ document: Document; deduplicated: boolean }>;
  list(): Promise<Document[]>;
  summary(): Promise<Summary>;
  detail(id: string, metadataOnly?: boolean): Promise<Detail>;
  alerts(): Promise<Alert[]>;
  edit<T>(id: string, update: (state: DocumentState) => T): Promise<T>;
  close(): Promise<void>;
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

// Keep room for a queued job to record its bounded classification and alerts,
// even if intake fills the store while the worker is waiting on inference.
function stateBytes({ document, alerts }: DocumentState) {
  const pending = document.status === "received" ? 128 : document.status === "classifying" ? 120 : 0;
  return jsonBytes(document) + jsonBytes(alerts) + pending * 1024;
}

export class MemoryStore implements DocumentStore {
  readonly mode = "memory";
  private readonly records = new Map<string, Detail>();
  private readonly keys = new Map<string, string>();
  private readonly hashes = new Map<string, string>();
  private bytes = 0;

  constructor(private readonly maxBytes = 128 * 1024 * 1024) {}

  async healthCheck() {}

  private reserve(bytes: number) {
    if (this.bytes + bytes > this.maxBytes) throw new HttpError(507, "Memory store full. Use PostgreSQL for larger workloads.");
    this.bytes += bytes;
  }

  async insert({ document, payload, event, idempotencyKey }: Intake) {
    const previous = this.keys.get(idempotencyKey) ?? this.hashes.get(document.contentHash);
    if (previous) return { document: structuredClone(this.records.get(previous)!.document), deduplicated: true };
    const record = { document, payload, events: [event], alerts: [] };
    // Base64 is ASCII. Count it without making another large serialized copy.
    const payloadBytes = Buffer.byteLength(payload.body) + jsonBytes(document.attachments) +
      payload.attachments.reduce((sum, file) => sum + (file.contentBase64?.length ?? 0), 0);
    this.reserve(payloadBytes + stateBytes(record) + jsonBytes(record.events) + Buffer.byteLength(idempotencyKey));
    this.records.set(document.id, structuredClone(record));
    this.keys.set(idempotencyKey, document.id);
    this.hashes.set(document.contentHash, document.id);
    return { document, deduplicated: false };
  }

  private get(id: string) {
    const record = this.records.get(id);
    if (!record) throw new HttpError(404, "Document not found");
    return record;
  }

  async list() {
    return Array.from(this.records.values(), r => structuredClone(r.document)).reverse();
  }

  async summary(): Promise<Summary> {
    const pipeline = emptyPipeline();
    const alertCounts = { total: 0, active: 0, acknowledged: 0, resolved: 0 };
    let totalMs = 0;
    let timed = 0;
    for (const { document, alerts } of this.records.values()) {
      pipeline[document.status]++;
      if (document.classificationMs !== null) {
        totalMs += document.classificationMs;
        timed++;
      }
      alertCounts.active += document.activeAlerts;
      alertCounts.total += alerts.length;
      for (const alert of alerts) {
        if (alert.acknowledgedAt) alertCounts.acknowledged++;
        if (alert.resolvedAt) alertCounts.resolved++;
      }
    }
    return {
      pipeline, alertCounts, activeAlerts: alertCounts.active,
      queueDepth: pipeline.received + pipeline.classifying,
      averageClassificationMs: timed ? Math.round(totalMs / timed) : 0,
    };
  }

  async detail(id: string, metadataOnly = false) {
    const record = this.get(id);
    if (!metadataOnly) return structuredClone(record);
    const payload = { body: record.payload.body, attachments: record.document.attachments };
    return structuredClone({ ...record, payload });
  }

  async alerts() {
    return structuredClone([...this.records.values()].flatMap(r => r.alerts));
  }

  async edit<T>(id: string, update: (state: DocumentState) => T) {
    const record = this.get(id);
    const state: DocumentState = {
      document: structuredClone(record.document), alerts: structuredClone(record.alerts), events: [],
    };
    const result = structuredClone(update(state));
    this.reserve(stateBytes(state) - stateBytes(record) + (state.events.length ? jsonBytes(state.events) : 0));
    record.document = state.document;
    record.alerts = state.alerts;
    record.events.push(...state.events);
    return result;
  }

  async close() {}
}
