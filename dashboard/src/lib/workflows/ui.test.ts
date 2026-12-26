import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { FlowCanvas, countSteps, newStep } from "@/components/workflows/FlowCanvas";
import { RunHistory, RunTrace } from "@/components/workflows/RunHistory";
import { TriggerEditor, WebhookSetup } from "@/components/workflows/TriggerEditor";
import { WorkflowStudio, workflowDraft } from "@/components/workflows/WorkflowStudio";
import type { Step, Workflow, WorkflowRun } from "./types";

const saved: Workflow = {
  name: "Orders", id: "1", trigger: { type: "webhook" }, steps: [newStep("internal")],
  keyVersion: 2, paused: true, nextRun: null, updatedAt: "2026-12-25T09:00:00Z",
};

describe("Workflow studio", () => {
  it("starts with a labelled, safe example while fetching the library", () => {
    const html = renderToStaticMarkup(createElement(WorkflowStudio));
    expect(html).toContain('aria-label="Flow canvas"');
    expect(html).toContain('aria-label="Dry-run simulator"');
    expect(html).toContain("Dry run");
    expect(html).toContain("Save and activate");
    expect(html).toContain('role="status"');
    expect(html).not.toContain("Run live");
  });

  it("makes both branches editable and every step reorderable by keyboard", () => {
    const steps: Step[] = [
      { type: "condition", field: "priority", equals: "high", then: [newStep("notification")], else: [newStep("http")] },
      newStep("ai"),
    ];
    expect(countSteps(steps)).toBe(4);
    const html = renderToStaticMarkup(createElement(FlowCanvas, { steps, remaining: 20, change: vi.fn() }));
    expect(html).toContain('aria-label="Move step 2 up"');
    expect(html).toContain('aria-label="Move step 1 down"');
    expect(html).toContain('aria-label="Remove step 1.then.1"');
    expect(html).toContain('aria-label="Remove step 1.else.1"');
    expect(html).toContain("Fixed message");
    expect(html).toContain("Request method");
    expect(html).toContain("Output type 1");
    expect(html).toContain("Require local AI only");
    expect(html).toContain('type="checkbox" checked=""');
    expect(html).toContain("shared AI adapter");
  });

  it("avoids duplicating credentials or server state when saving and simulating edits", () => {
    const input = { ...saved, webhookSecret: "private", trigger: {
      type: "email" as const, address: "sales@example.com", allowedSenders: [" team@example.com ", ""],
    } };
    expect(workflowDraft(input)).toEqual({
      name: saved.name, steps: saved.steps,
      trigger: { ...input.trigger, allowedSenders: ["team@example.com"] },
    });
    const html = renderToStaticMarkup(createElement(TriggerEditor, { trigger: input.trigger, change: vi.fn() }));
    expect(html).toContain("Allowed senders");
    expect(html).toContain("Forwarding address");
  });

  it("announces invalid schedules and ties cron input to format help", () => {
    const html = renderToStaticMarkup(createElement(TriggerEditor, {
      trigger: { type: "cron", expression: "bad" }, change: vi.fn(),
    }));
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('aria-describedby="schedule-help"');
    expect(html).toContain('id="schedule-help"');
  });

  it("documents the signed input and masks replacement keys", () => {
    const scope = "a".repeat(64);
    const html = renderToStaticMarkup(createElement(WebhookSetup, { workflow: saved, scope, rotate: vi.fn() }));
    expect(html).toContain(`/api/workflows/1/webhook?scope=${scope}`);
    expect(html).toContain(`timestamp.${scope}.1.rawBody`);
    expect(html).toContain("x-switchyard-signature");
    expect(html).toContain('type="password"');
    expect(html).toContain("Rotate signing key");
  });

  it("renders timing and status as text and never renders payload values", () => {
    const run: WorkflowRun = {
      id: "r1", workflowId: saved.id, dryRun: false, status: "failed", startedAt: saved.updatedAt,
      durationMs: 57, payload: "[redacted]",
      steps: [{ path: "1", type: "http", status: "failed", durationMs: 57, detail: "<script>alert(1)</script>" }],
    };
    const html = renderToStaticMarkup(createElement(RunTrace, { run }));
    expect(html).toContain("failed");
    expect(html).toContain("57 ms");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("[redacted]");
    expect(renderToStaticMarkup(createElement(RunHistory, { workflowId: saved.id }))).toContain('aria-label="Live run history"');
  });
});
