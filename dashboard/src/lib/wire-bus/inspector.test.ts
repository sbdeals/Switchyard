import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inspectorScope, WireBusInspector } from "@/components/wire-bus/WireBusInspector";
import { loadSnapshot } from "@/components/wire-bus/ProjectWires";
import { WireTraces } from "@/components/wire-bus/WireTraces";
import { parseEstimate, previewMessage, RouterStrip } from "@/components/wire-bus/RouterStrip";
import type { WireTraceRecord } from "./types";

const span = { traceId: "a".repeat(32), spanId: "b".repeat(16) };
const at = "2026-12-25T15:00:00.000Z";
const trace: WireTraceRecord = {
  wireId: "forms", targetNodeId: "extract", updatedAt: at, status: "succeeded",
  envelope: {
    ...span, version: 1, id: "doc-1", graphRevision: "g1", schema: "document@1", occurredAt: at,
    scope: { tenantId: "office", projectId: "office", environmentId: "prod" },
    keyVersion: "k1", contentId: `hmac-sha256:${"c".repeat(64)}`, idempotencyKey: "opaque-receipt",
    dataClass: "restricted-pii", payload: { ssn: "[REDACTED]", status: "paid", amount: 12 },
    redaction: { policyRevision: "wire-v1", masked: ["/ssn"], omitted: ["/a~1b/token", "/a~1~0b/0//api_key"] },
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
  afterEach(() => vi.unstubAllGlobals());

  it("opens an accessible dialog scoped to the workspace project", () => {
    const html = renderToStaticMarkup(createElement(WireBusInspector, {
      projects: [{ projectId: "first", name: "First <script>" }, { projectId: "office", name: "Office" }],
      selectedProjectId: "office", onClose: () => {},
    }));
    expect(html).toContain('role="dialog" aria-modal="true"');
    expect(html).toContain('aria-label="Close wire inspector"');
    expect(html).toContain('data-autofocus="true"');
    expect(html).toContain('aria-label="Wire inspector details" tabindex="0"');
    expect(html).toContain("First &lt;script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).toContain('value="office" selected=""');
    expect(html).toContain("Loading wires");
  });

  it("keeps credential-shaped project metadata and nonessential fields out of the inspector props", () => {
    const projects = [
      { projectId: "office", name: "Bearer raw", environments: ["secret"] },
      { projectId: "123-45-6789", name: "ignored" },
    ];
    expect(inspectorScope(projects, projects[1].projectId)).toEqual({
      projects: [{ projectId: "office", name: "office" }], selectedProjectId: "",
    });
  });

  it("offers clear empty states without polling a missing project", () => {
    for (const projects of [[], [{ projectId: "other", name: "Other" }]]) {
      const html = renderToStaticMarkup(createElement(WireBusInspector, {
        projects, selectedProjectId: "removed", onClose: () => {},
      }));
      expect(html).toContain(projects.length ? "Choose a project" : "Create a project");
      expect(html).not.toContain("Loading wires");
    }
    expect(renderToStaticMarkup(createElement(WireTraces, { traces: [], total: 0, succeeded: 0 }))).toContain("No envelopes yet.");
  });

  it("displays only the redacted preview and operational details as inert text", () => {
    const html = renderToStaticMarkup(createElement(WireTraces, { traces: [trace], total: 1, succeeded: 1 }));
    for (const field of [
      "Local-Only Enforced", "Local · local-ollama", span.traceId, span.spanId, "d".repeat(16),
      "17 ms", "LOCAL_COMPUTE_UNAVAILABLE", "Write skipped", "trust: data-only", "/ssn", "/a~1b/token",
      "[REDACTED]", "paid", "/a~1~0b/0//api_key", "queued", "failed", "dead lettered", "replayed", "running", "succeeded",
    ]) expect(html).toContain(field);
    expect(html).toMatch(/aria-expanded="true" aria-controls="([^"]+)".+id="\1"/);
    expect(html).toContain('tabindex="0" aria-label="Redacted payload"');
    expect(html).toContain('tabindex="0" aria-label="Redaction manifest"');
    expect(html).not.toContain("<script>");
    expect(html).not.toContain(trace.envelope.idempotencyKey);
    expect(html).not.toContain(trace.envelope.contentId);
  });

  it("hides unexpected raw values, unsafe pointer paths and cyclic previews", () => {
    const cycle: unknown[] = [];
    cycle.push(cycle);
    for (const patch of [
      { payload: { email: "name@example.test" } }, { payload: "<script>" }, { payload: 123456789 },
      { payload: { password: "approved" } }, { payload: { ssn: { count: 123 } } },
      { payload: { "123-45-6789": false } }, { payload: { pin: 1234 } }, { payload: cycle },
      { redaction: { ...trace.envelope.redaction, masked: ["/rows/0/name@example.test"] } },
      { redaction: { ...trace.envelope.redaction, omitted: ["/a~2b/token"] } },
    ]) {
      const invalid = { ...trace, envelope: { ...trace.envelope, ...patch } } as WireTraceRecord;
      const html = renderToStaticMarkup(createElement(WireTraces, { traces: [invalid], total: 1, succeeded: 0 }));
      expect(html).toContain("preview unavailable");
      expect(html).not.toMatch(/name@example|123-45|123456789|script|~2b/);
    }
  });

  it("rejects stale cross-project and unprojected responses before storing component state", async () => {
    for (const patch of [
      { scope: { ...trace.envelope.scope, projectId: "other" } },
      { scope: { ...trace.envelope.scope, tenantId: "other" } },
      { payload: { token: "Bearer raw" } },
    ]) {
      const invalid = { ...trace, envelope: { ...trace.envelope, ...patch } };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ traces: [invalid], deadLetters: [] }))
        .mockResolvedValueOnce(Response.json({})));
      await expect(loadSnapshot("office", new AbortController().signal)).rejects.toThrow("Invalid wire snapshot.");
    }
  });

  it("accepts the matching projection but never retains DLQ error text or raw codes", async () => {
    const deadLetters = [{
      wireId: "forms", envelopeId: "doc-1", dataClass: "private", status: "pending", attempt: 1,
      code: "Bearer raw", failedAt: at, errorMessage: "name@example.test",
    }];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ traces: [trace], deadLetters }))
      .mockResolvedValueOnce(Response.json({ workers: [] })));
    const { page } = await loadSnapshot("office", new AbortController().signal);
    expect(page.traces).toEqual([trace]);
    expect(page.deadLetters[0].code).toBe("DELIVERY_FAILED");
    expect(JSON.stringify(page)).not.toMatch(/Bearer|name@example|errorMessage/);
  });

  it("cancels the other no-store read immediately if one endpoint denies access", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({}, { status: 403 })).mockReturnValueOnce(new Promise(() => {}));
    vi.stubGlobal("fetch", fetch);
    await expect(loadSnapshot("office", new AbortController().signal)).rejects.toMatchObject({ status: 403 });
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [url, options] of fetch.mock.calls) {
      expect(url).toContain("projectId=office");
      expect(options.cache).toBe("no-store");
      expect(options.signal.aborted).toBe(true);
    }
  });

  it("rejects estimates that could round before preview or overflow", () => {
    for (const input of [null, "", "-0", "-1", "0.1", "1e-999", "1.0000000000000001", "NaN", "9007199254740992"]) {
      expect(parseEstimate(input)).toBeNull();
    }
    expect(parseEstimate("0")).toBe(0);
    expect(parseEstimate("9007199254740991")).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("renders only known preview codes and validated worker identities", () => {
    const denial = previewMessage({
      allowed: false, code: "BUDGET_EXCEEDED", reason: "Bearer raw", deadLetterRecommended: true,
    }, "private");
    expect(denial.message).toContain("BUDGET_EXCEEDED");
    expect(denial.message).not.toContain("Bearer");
    expect(() => previewMessage({
      allowed: true, worker: { id: "123-45-6789", kind: "local-ollama", locality: "local" },
    }, "private")).toThrow("Invalid worker identity");
    const cloud = { allowed: true, worker: { id: "cloud", kind: "cloud-openai", locality: "cloud" } } as const;
    for (const classification of ["private", "restricted-pii", " Public", "PRIVATE"]) {
      expect(() => previewMessage(cloud, classification)).toThrow();
    }
    expect(previewMessage(cloud, "public").message).toContain("Allowed");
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

  it("opens the privacy planner from the Compute Router command and preserves the automatic preview", () => {
    const html = renderToStaticMarkup(createElement(RouterStrip, { projectId: "office", initialPreview: true, router: {
      policy: { localOnly: ["private", "restricted-pii"] }, workers: [],
      budget: { budgetMicroUsd: 100, spentMicroUsd: 0, reservedMicroUsd: 0, remainingMicroUsd: 100 },
    } }));
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-label="Policy preview"');
    expect(html).toContain('value="restricted-pii" selected="">Sensitive personal data');
    expect(html).toContain("1,000,000 µUSD = $1");
    expect(html).toContain("Compare a privacy goal");
    expect(html).toContain("This selection requires self-hosted AI.");
    expect(html).toContain("Inkling 2 Mini");
    expect(html.match(/<input [^>]*type="radio"[^>]*disabled/g)).toHaveLength(2);
    expect(html).toContain("Automatic");
    expect(html).toContain("Preview route");
  });

  it("rejects unsupported preview grants and describes remote self-hosted workers accurately", () => {
    const cloud = { allowed: true, worker: { id: "cloud", kind: "cloud-openai", locality: "cloud" } } as const;
    const peer = { allowed: true, worker: { id: "mesh", kind: "tailscale-cluster", locality: "local" } } as const;
    const denied = { allowed: false, code: "COMPUTE_UNAVAILABLE", reason: "sensitive", deadLetterRecommended: true } as const;
    for (const tier of ["tee", "policy", "local"] as const) {
      expect(() => previewMessage(cloud, "public", tier)).toThrow("Invalid route preview");
    }
    expect(previewMessage(peer, "private", "local").message).toContain("another machine");
    expect(previewMessage(denied, "public", "tee").message).toContain("attestation");
    expect(previewMessage(denied, "public", "policy").message).toContain("zero-retention");
    expect(previewMessage(denied, "private", "tee").message).toContain("must stay");
    expect(previewMessage(denied, "public", "policy").message).not.toContain("sensitive");
  });
});
