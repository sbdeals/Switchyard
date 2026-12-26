import "server-only";
import { randomBytes } from "node:crypto";
import { contentId, KEY_VERSION, redactPayload, tenantDigest } from "./redaction";
import type { SwitchyardEnvelope } from "./types";
import { isDataClass, isRecord, isSpanId, isTimestamp, isWireId, requireValid } from "./validation";

function schema(value: unknown): value is SwitchyardEnvelope["schema"] {
  if (typeof value !== "string") return false;
  const [name, version, ...extra] = value.split("@");
  return isWireId(name) && /^[1-9]\d{0,8}$/.test(version) && !extra.length;
}

/** Never copy untrusted metadata, a caller's redaction claim, or a claimed
 * receipt into the durable projection. Only the server can issue replays. */
export function projectEnvelope(input: unknown, secret: string): SwitchyardEnvelope {
  requireValid(isRecord(input) && input.version === 1 && isRecord(input.scope) && isRecord(input.provenance));
  const { tenantId, projectId, environmentId } = input.scope;
  const { sourceNodeId, sourceEventId, parentEnvelopeIds, trust } = input.provenance;
  const { id, traceId, spanId, parentSpanId, idempotencyKey, dataClass, graphRevision, occurredAt } = input;
  requireValid(isWireId(tenantId) && isWireId(projectId) && isWireId(environmentId)
    && isWireId(id) && schema(input.schema) && isWireId(graphRevision)
    && typeof traceId === "string" && /^[0-9a-f]{32}$/.test(traceId) && !/^0+$/.test(traceId)
    && isSpanId(spanId) && (parentSpanId === undefined || (isSpanId(parentSpanId) && parentSpanId !== spanId))
    && isTimestamp(occurredAt) && isDataClass(dataClass)
    && typeof idempotencyKey === "string" && idempotencyKey.trim() && idempotencyKey.length <= 256
    && trust === "data-only" && isWireId(sourceNodeId) && isWireId(sourceEventId)
    && input.provenance.replayOfSpanId === undefined && input.deadLetter === undefined
    && Array.isArray(parentEnvelopeIds) && parentEnvelopeIds.length <= 32 && parentEnvelopeIds.every(isWireId));
  const { redactedPayload, redaction } = redactPayload(input.payload, dataClass);
  return {
    version: 1, scope: { tenantId, projectId, environmentId },
    id, traceId, spanId, parentSpanId, schema: input.schema, graphRevision, occurredAt, dataClass,
    // Idempotency keys often contain account or customer identifiers.
    idempotencyKey: tenantDigest(tenantId, "idempotency", idempotencyKey, secret),
    contentId: contentId(tenantId, input.payload, secret), keyVersion: KEY_VERSION,
    payload: redactedPayload, redaction,
    provenance: { sourceNodeId, sourceEventId, parentEnvelopeIds: [...parentEnvelopeIds], trust },
  };
}

export function replayEnvelope(previous: SwitchyardEnvelope): SwitchyardEnvelope {
  let spanId: string;
  do { spanId = randomBytes(8).toString("hex"); } while (!isSpanId(spanId) || spanId === previous.spanId);
  return {
    ...previous, spanId, parentSpanId: previous.spanId,
    provenance: { ...previous.provenance, replayOfSpanId: previous.spanId },
  };
}
