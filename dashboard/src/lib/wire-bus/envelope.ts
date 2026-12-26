import "server-only";
import { randomBytes } from "node:crypto";
import { types } from "node:util";
import { KEY_VERSION, projectPayload, tenantDigest } from "./redaction";
import type { SwitchyardEnvelope } from "./types";
import { isDataClass, isRecord, isSchema, isSpanId, isTimestamp, isWireId, requireValid } from "./validation";

// Direct producers get the same data-only boundary as JSON requests. Ignore
// inherited fields and reject accessors before reading classification or IDs.
export function ownRecord(input: unknown): Record<string, unknown> {
  requireValid(!types.isProxy(input) && isRecord(input));
  const keys = Reflect.ownKeys(input);
  requireValid(keys.length <= 64);
  const result = Object.create(null);
  for (const key of keys) {
    const property = Object.getOwnPropertyDescriptor(input, key);
    requireValid(typeof key === "string" && key.length <= 128 && property?.enumerable && Object.hasOwn(property, "value"));
    result[key] = property.value;
  }
  return result;
}

function parents(value: unknown): string[] {
  requireValid(!types.isProxy(value) && Array.isArray(value) && value.length <= 32);
  return Array.from({ length: value.length }, (_, i) => {
    const property = Object.getOwnPropertyDescriptor(value, i);
    requireValid(property && Object.hasOwn(property, "value") && isWireId(property.value));
    return property.value;
  });
}

/** Never copy untrusted metadata, a caller's redaction claim, or a claimed
 * receipt into the durable projection. Only the server can issue replays. */
export function projectEnvelope(raw: unknown, secret: string): SwitchyardEnvelope {
  const input = ownRecord(raw);
  const { tenantId, projectId, environmentId } = ownRecord(input.scope);
  const { sourceNodeId, sourceEventId, parentEnvelopeIds, trust, replayOfSpanId } = ownRecord(input.provenance);
  const { id, traceId, spanId, parentSpanId, idempotencyKey, dataClass, graphRevision, occurredAt } = input;
  requireValid(input.version === 1 && isWireId(tenantId) && isWireId(projectId) && isWireId(environmentId)
    && isWireId(id) && isSchema(input.schema) && isWireId(graphRevision)
    && typeof traceId === "string" && /^[0-9a-f]{32}$/.test(traceId) && !/^0+$/.test(traceId)
    && isSpanId(spanId) && (parentSpanId === undefined || (isSpanId(parentSpanId) && parentSpanId !== spanId))
    && isTimestamp(occurredAt) && isDataClass(dataClass)
    && typeof idempotencyKey === "string" && idempotencyKey.length <= 256 && idempotencyKey.trim()
    && idempotencyKey.isWellFormed()
    && trust === "data-only" && isWireId(sourceNodeId) && isWireId(sourceEventId)
    && replayOfSpanId === undefined && input.deadLetter === undefined);
  const parentIds = parents(parentEnvelopeIds);
  const { redactedPayload, redaction, contentId } = projectPayload(tenantId, input.payload, secret);
  // Long decimal strings can be embedded even in valid hex trace context.
  // Preserve correlation across spans without forwarding these digits.
  const opaque = (value: string) => {
    if (!/\d{9}/.test(value)) return value;
    const digest = tenantDigest(tenantId, "trace-context", value, secret).slice(0, value.length);
    return digest.replace(/\d{9}/g, digits => digits.slice(0, 8) + "a");
  };
  const span = opaque(spanId);
  const parent = parentSpanId && opaque(parentSpanId);
  requireValid(span !== parent);
  return {
    version: 1, scope: { tenantId, projectId, environmentId },
    id, traceId: opaque(traceId), spanId: span, parentSpanId: parent,
    schema: input.schema, graphRevision, occurredAt, dataClass,
    idempotencyKey: tenantDigest(tenantId, "idempotency", idempotencyKey, secret),
    contentId, keyVersion: KEY_VERSION, payload: redactedPayload, redaction,
    provenance: { sourceNodeId, sourceEventId, parentEnvelopeIds: parentIds, trust },
  };
}

export function replayEnvelope(previous: SwitchyardEnvelope): SwitchyardEnvelope {
  let spanId: string;
  do { spanId = randomBytes(8).toString("hex"); } while (!isSpanId(spanId) || /\d{9}/.test(spanId) || spanId === previous.spanId);
  return {
    ...previous, spanId, parentSpanId: previous.spanId,
    provenance: { ...previous.provenance, replayOfSpanId: previous.spanId },
  };
}
