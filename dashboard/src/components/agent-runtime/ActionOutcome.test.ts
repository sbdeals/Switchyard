import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ApprovalRecord } from "@/lib/agent-runtime/types";
import type { ServiceContextNode, UnifiedContextSnapshot } from "@/lib/context-graph/types";
import { ActionOutcome } from "./ActionOutcome";
import { AgentConversation } from "./AgentConversation";

const before = "2026-02-01T00:00:00Z";
const decidedAt = "2026-02-01T00:01:00Z";
const createdAt = "2026-02-01T00:01:02Z";
const completedAt = "2026-02-01T00:01:03Z";
const asOf = "2026-02-01T00:02:00Z";
const cursor = { graphRevision: "same", policyRevision: "v2", snapshotId: "snap", viewId: "view", sequence: Date.parse(asOf) };
const service: ServiceContextNode = {
  serviceId: "web", environmentId: "prod", name: "Web", appName: "web", trust: "data-only", kind: "application",
  status: "done", health: "running", domains: ["private.example"], dockerImage: null, sourceType: null,
  envShape: [], pending: { status: "unavailable", count: null },
  deployments: [{ createdAt, startedAt: null, finishedAt: null, status: "error" }],
};
const graph: UnifiedContextSnapshot = {
  ...cursor, cursor, scope: { projectId: "p" }, services: [service], asOf, pendingChanges: service.pending, logs: [], edges: [],
};
const restart: ApprovalRecord = {
  id: "id", status: "executed", createdAt: before, expiresAt: "2026-02-01T00:15:00Z", decidedAt, completedAt,
  actionDigest: "digest", action: {
    kind: "service.restart", targetId: "web", environmentId: "prod", targetName: "Web",
    stateVersion: "v1", idempotencyKey: "op", graphRevision: cursor.graphRevision, risk: "medium", diff: "canary",
  },
};
const deploy: ApprovalRecord = { ...restart, action: { ...restart.action, kind: "service.deploy" } };
const render = (approval = restart, snapshot = graph) => renderToStaticMarkup(
  createElement(ActionOutcome, { approval, graph: snapshot, onRefresh: vi.fn() }),
);

describe("ActionOutcome", () => {
  it("reports a fresh runtime even with the same revision, without certifying the restart or a public endpoint", () => {
    const html = render();
    expect(html).toContain("Request dispatched. Restart unverified.");
    expect(html).toContain("Runtime running");
    expect(html).toContain(asOf);
    expect(html).toContain('href="/?service=web&amp;tab=overview"');
    expect(html).toContain("Refresh status");
    expect(html).not.toMatch(/private.example|canary|Deployment record|restarted|publicly available/i);
  });

  it.each([before, completedAt, "invalid"])("hides snapshots without a later timestamp (%s)", (time) => {
    const html = render(deploy, { ...graph, asOf: time, graphRevision: "changed" });
    expect(html).toContain("No service status available");
    expect(html).not.toMatch(/Runtime running|Deployment record/);
  });

  it.each([undefined, "invalid", before])("ignores missing or inconsistent request completion times (%s)", (time) => {
    expect(render({ ...deploy, completedAt: time })).not.toMatch(/Runtime running|Deployment record/);
  });

  it.each([
    { ...graph, scope: { projectId: "p", environmentId: "dev" } },
    { ...graph, services: [{ ...service, environmentId: "dev" }] },
    { ...graph, services: [{ ...service, serviceId: "other" }] },
  ])("does not show a different target or link to it", (snapshot) => {
    expect(render(restart, snapshot)).not.toMatch(/Runtime running|href=/);
  });

  it("shows a separate deployment record created during dispatch without attributing it to the request", () => {
    const html = render(deploy);
    expect(html).toContain("Deployment outcome unverified");
    expect(html).toContain("Deployment record · error");
    expect(html).toContain(createdAt);
    expect(html).toContain('href="/?service=web&amp;tab=deployments"');
  });

  it.each([null, before, decidedAt, "2026-02-02T00:00:00Z"])("ignores unrelated deployment timestamps (%s)", (time) => {
    const deployments = [{ ...service.deployments[0], createdAt: time }];
    expect(render(deploy, { ...graph, services: [{ ...service, deployments }] })).not.toContain("Deployment record");
  });

  it("uses the database overview and preserves unavailable runtime even after a successful prior deploy", () => {
    const database = { ...service, kind: "database", health: "unavailable" } as const;
    const html = render(deploy, { ...graph, services: [database] });
    expect(html).toContain("Runtime unavailable");
    expect(html).toContain("tab=overview");
    expect(html).not.toMatch(/Deployment record|Runtime running/);
  });

  it("keeps uncertain and failed requests distinct from dispatch and rejection", () => {
    const uncertain = render({ ...restart, status: "approved", completedAt: undefined });
    expect(uncertain).toContain("Execution unconfirmed");
    expect(uncertain).not.toMatch(/dispatched|Runtime running/);
    const failed = render({ ...restart, status: "failed" });
    expect(failed).toContain("Check for partial changes");
    expect(failed).toContain("Runtime running");
    expect(failed).not.toContain("dispatched");
    expect(render({ ...restart, status: "rejected" })).not.toMatch(/Runtime running|dispatched|href=|Refresh status/);
    expect(render({ ...restart, status: "pending_approval" })).toBe("");
  });

  it("does not treat a template or variable change as a service launch", () => {
    const base = restart.action;
    const template = render({ ...restart, action: { ...base, kind: "blueprint.apply", templateVersion: "1" } });
    const variable = render({ ...restart, action: {
      ...base, kind: "env.update", envKey: "URL", referenceScope: "project", referenceKey: "HOST",
    } });
    expect(variable).toContain("Deploy separately");
    expect(template + variable).not.toMatch(/Runtime running|Deployment record|href=|Refresh status/);
  });

  it("keeps the readback visible in chat for direct changes without offering to execute again", () => {
    const html = renderToStaticMarkup(createElement(AgentConversation, {
      session: {
        id: "s", projectId: "p", activeDriver: "builtin", cursor, createdAt: before, updatedAt: completedAt,
        snapshots: [cursor], approvals: [{ ...restart, runNow: true }], handoffs: [], resources: [], turns: [],
      },
      graph, projectName: "Project", environmentLabel: () => "Production", drivers: [],
      settings: { name: "Agent", access: "full", canEdit: true, revision: "v1" },
      disabled: true, pendingPrompt: "", progress: "", partial: "", refresh: vi.fn(), decide: vi.fn(), turn: vi.fn(),
    }));
    expect(html).toContain("Restart unverified");
    expect(html).toContain("Runtime running");
    expect(html).toMatch(/<button[^>]+disabled[^>]*>Refresh status/);
    expect(html).not.toMatch(/Approve|Reject/);
  });
});
