import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WireBusInspector } from "@/components/wire-bus/WireBusInspector";
import { WireTraces } from "@/components/wire-bus/WireTraces";
import { RouterStrip } from "@/components/wire-bus/RouterStrip";
import type { WireTraceRecord } from "./types";

const span = { traceId: "a".repeat(32), spanId: "b".repeat(16) };
const at = "2026-12-25T15:00:00.000Z";
const trace: WireTraceRecord = {
  wireId: "forms", targetNodeId: "extract", updatedAt: at, status: "succeeded",
  envelope: {
    ...span, version: 1, id: "doc-1", graphRevision: "g1", schema: "document@1", occurredAt: at,
    scope: { tenantId: "firm", projectId: "office", environmentId: "prod" },
    keyVersion: "k1", contentId: `hmac-sha256:${"c".repeat(64)}`, idempotencyKey: "opaque-receipt",
    dataClass: "restricted-pii", payload: { ssn: "[MASKED]", html: "<script>" },
    redaction: { policyRevision: "v1", masked: ["/ssn"], omitted: ["/a~1b/token"] },
    provenance: { sourceNodeId: "mail", sourceEventId: "m1", parentEnvelopeIds: [], trust: "data-only" },
  },
  hops: [
    { ...span, at, attempt: 1, status: "queued" },
    { ...span, at, attempt: 1, status: "failed", code: "LOCAL_COMPUTE_UNAVAILABLE" },
    { ...span, at, attempt: 1, status: "dead_lettered" },
    { ...span, at, attempt: 2, status: "replayed", replayOfSpanId: span.spanId, spanId: "d".repeat(16) },
    { ...span, at, attempt: 2, status: "running", spanId: "d".repeat(16) },
    {
      ...span, at, attempt: 2, status: "succeeded", spanId: "d".repeat(16), workerId: "mini",
      workerKind: "local-ollama", locality: "local", effect: "skipped", durationMs: 17,
    },
  ],
};

describe("wire inspector", () => {
  it("opens an accessible dialog scoped to the workspace project", () => {
    const html = renderToStaticMarkup(createElement(WireBusInspector, {
      projects: [{ projectId: "first", name: "First" }, { projectId: "office", name: "Office" }],
      selectedProjectId: "office", onClose: () => {},
    }));
    expect(html).toContain('role="dialog" aria-modal="true"');
    expect(html).toContain('aria-label="Close wire inspector"');
    expect(html).toContain('value="office" selected=""');
    expect(html).toContain("Loading wires");
  });

  it("displays only the redacted preview and operational details as inert text", () => {
    const html = renderToStaticMarkup(createElement(WireTraces, { traces: [trace], total: 1, succeeded: 1 }));
    for (const field of [
      "Local-Only Enforced", "Local · local-ollama", span.traceId, span.spanId, "d".repeat(16),
      "17 ms", "LOCAL_COMPUTE_UNAVAILABLE", "Write skipped", "trust: data-only", "/ssn", "/a~1b/token",
      "[MASKED]", "&lt;script&gt;", "queued", "failed", "dead lettered", "replayed", "running", "succeeded",
    ]) expect(html).toContain(field);
    expect(html).not.toContain("<script>");
    expect(html).not.toContain(trace.envelope.idempotencyKey);
    expect(html).not.toContain(trace.envelope.contentId);
  });

  it("shows stale heartbeat health, integer budget, slot usage and preview control", () => {
    const html = renderToStaticMarkup(createElement(RouterStrip, { projectId: "office", router: {
      policy: { localOnly: ["private", "restricted-pii"] },
      workers: [{
        id: "mini", kind: "local-ollama", locality: "local", activeSlots: 0, maxSlots: 2,
        lastHeartbeatAt: at, heartbeatExpired: true, heartbeatTtlMs: 15_000, status: "offline",
        fencingToken: 11, supportsDataClasses: ["private", "restricted-pii"],
      }],
      budget: { budgetMicroUsd: 100, spentMicroUsd: 31, reservedMicroUsd: 11, remainingMicroUsd: 58 },
    } }));
    for (const field of ["offline · stale", "0/2 slots used", "58 of 100 remaining", "31 spent", "11 reserved", "Policy preview"]) {
      expect(html).toContain(field);
    }
  });
});
