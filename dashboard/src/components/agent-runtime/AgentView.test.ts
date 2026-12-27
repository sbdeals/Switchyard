import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession, ApprovalRecord } from "@/lib/agent-runtime/types";
import { builtinDriver } from "@/lib/agent-runtime/types";
import type { AgentSettings } from "@/lib/agent-runtime/preferences-types";
import type { UnifiedContextSnapshot } from "@/lib/context-graph/types";
import { AgentView } from "./AgentView";
import { AgentSettingsDialog } from "./AgentSettingsDialog";
import { modelInstructions } from "@/lib/agent-runtime/model-instructions";

const ui = vi.hoisted(() => ({ preferences: vi.fn(), chat: vi.fn(), expired: false }));
vi.mock("./use-agent-settings", () => ({ useAgentSettings: ui.preferences }));
vi.mock("./use-agent-session", () => ({ useAgentSession: ui.chat }));
vi.mock("@/lib/session-expiry", () => ({ isSessionExpired: () => ui.expired, subscribeSessionExpiry: vi.fn() }));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));

const project = { projectId: "p", name: "Store", environments: [{ environmentId: "e", name: "Production" }] };
const settings: AgentSettings = { name: "Scout", access: "ask", canEdit: true, revision: "r" };

it("discloses the connected model's actual instructions and the scope of Full access", () => {
  const html = renderToStaticMarkup(createElement(AgentSettingsDialog, {
    settings: { ...settings, access: "full" }, projectName: "Shop",
    error: "", save: vi.fn(), close: vi.fn(),
  }));
  expect(html).toContain(renderToStaticMarkup(modelInstructions));
  expect(html).toContain("temporary tool policy");
  expect(html).toContain("Your project permissions still apply");
});
const time = "2025-01-01T00:00:00Z";
const cursor = { snapshotId: "x", viewId: "v", graphRevision: "g", sequence: 1, policyRevision: "s" };
const graph: UnifiedContextSnapshot = {
  ...cursor, cursor, scope: { projectId: "p" }, edges: [], asOf: time, pendingChanges: { status: "unavailable", count: null }, logs: [],
  services: [{
    name: "Payments", appName: "payments", kind: "application", serviceId: "svc", environmentId: "e", status: "done", health: "not-running",
    domains: [], dockerImage: null, sourceType: null, envShape: [], pending: { status: "unavailable", count: null }, trust: "data-only",
    deployments: [{ status: "done", createdAt: time, startedAt: null, finishedAt: time }],
  }],
};
const approval: ApprovalRecord = {
  id: "a", status: "pending_approval", actionDigest: "digest", createdAt: time, expiresAt: "2099-01-01T00:00:00Z",
  action: {
    kind: "service.restart", targetId: "svc", targetName: "Payments", environmentId: "e", risk: "medium", diff: "Stop, then start",
    stateVersion: "x", graphRevision: "g", idempotencyKey: "operation",
  },
};
const session: AgentSession = {
  id: "chat", projectId: "p", activeDriver: "local-ollama", cursor, snapshots: [], createdAt: time, updatedAt: time,
  approvals: [approval], handoffs: [], resources: [],
  turns: [{
    id: "turn", cursor, createdAt: time, kind: "plan", prompt: "", response: "Review <script> as plain text",
    source: "builtin", driverId: "local-ollama", approvalIds: ["a"],
    artifact: { id: "f", kind: "plan.propose", graphRevision: "g", summary: "Check Payments", serviceIds: ["svc"] },
  }],
};
const connection = { ...builtinDriver, id: "local-ollama", name: "Local Ollama" };

function render(overrides: Record<string, unknown> = {}) {
  ui.chat.mockReturnValue({
    data: { drivers: [builtinDriver, connection], sessions: [session], graph },
    session, driverId: session.activeDriver, busy: "", pendingPrompt: "", progress: "", partial: "", error: "", ...overrides,
  });
  return renderToStaticMarkup(createElement(AgentView, { projects: [project], selectedProjectId: null, services: [] }));
}

describe("Agent workspace", () => {
  beforeEach(() => {
    ui.expired = false;
    ui.preferences.mockReset().mockReturnValue({ settings, loading: false, error: "" });
    ui.chat.mockReset();
  });

  it("does not choose a project for the user when several are accessible", () => {
    const html = renderToStaticMarkup(createElement(AgentView, {
      projects: [project, { ...project, projectId: "other", name: "Other" }], selectedProjectId: null, services: [],
    }));
    expect(html).toContain("Choose a project");
    expect(ui.preferences).not.toHaveBeenCalled();
    expect(ui.chat).not.toHaveBeenCalled();
  });

  it("conceals the project, settings and chat after sign-out", () => {
    ui.expired = true;
    const html = render();
    expect(html).toContain("Session expired.");
    for (const text of ["Store", "Scout", "Payments", "Approve"]) expect(html).not.toContain(text);
    expect(ui.preferences).not.toHaveBeenCalled();
    expect(ui.chat).not.toHaveBeenCalled();
  });

  it("requires current settings and fresh session data before exposing history", () => {
    ui.preferences.mockReturnValueOnce({ settings: null, error: "Access denied." });
    expect(render()).toContain("Access denied.");
    expect(ui.chat).not.toHaveBeenCalled();
    const html = render({ data: null, error: "Permission changed." });
    expect(html).toContain("Reload session");
    expect(html).not.toContain("Payments");
    expect(html).not.toContain("Approve");
  });

  it("separates health, deployments and access without starting a chat", () => {
    const html = render({ session: null, driverId: "builtin" });
    expect(ui.chat).toHaveBeenCalledWith({ projectId: "p", environmentId: undefined }, { live: true, settingsRevision: settings.revision });
    expect(html).toContain("Ask Scout about Store");
    for (const text of ["Ask first", "Payments", "Stopped", "Completed", "Choose driver", "Agent actions", "Chat history", "New chat"]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain("after the last deployment");
    expect(html).not.toContain("may receive");
    expect(html).not.toContain("Approve");
  });

  it("labels overrides as custom even when the underlying preset is read only", () => {
    ui.preferences.mockReturnValueOnce({ settings: { ...settings, access: "read", toolRules: { app_power: "ask" } } });
    const html = render({ session: null });
    expect(html).toContain("Store / All environments · Local Ollama · Custom");
    expect(html).toContain(">Custom</span>");
    ui.preferences.mockReturnValueOnce({ settings: { ...settings, toolRules: {} } });
    expect(render({ session: null })).toContain(">Ask first</span>");
  });

  it("ties the approval to the response, discloses fallback and escapes model text", () => {
    const html = render();
    expect(html).toContain("Built-in analyzer · Fallback for Local Ollama");
    expect(html).toContain("may receive");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain(approval.action.diff);
    expect(html).toContain("Production");
    expect(html.match(/Approve restart/g)).toHaveLength(1);
    expect(html.indexOf("Review &lt;script&gt;")).toBeLessThan(html.indexOf("Approve restart"));
  });

  it("keeps a pending review visible but disabled in read-only mode", () => {
    ui.preferences.mockReturnValueOnce({ settings: { ...settings, access: "read", canEdit: false } });
    const html = render();
    expect(html).toContain("Read only. Changes are disabled.");
    expect(html).toMatch(/<button[^>]+disabled=""[^>]+aria-describedby="[^"]+"[^>]*>[^]*?Approve restart/);
  });

  it("shows real progress and Stop while a question is in flight", () => {
    const html = render({ canStop: true, stop: vi.fn(), busy: "Waiting", pendingPrompt: "Inspect this app", progress: "Reading context" });
    expect(html).toContain("Inspect this app");
    expect(html).toContain("Reading context");
    expect(html).toContain("Stop</button>");
    expect(html).not.toContain('aria-label="Send message"');
  });

  it("labels a direct action and never claims a restart was verified", () => {
    const html = render({ session: { ...session, approvals: [{ ...approval, status: "executed", runNow: true }] } });
    expect(html).toContain(">Restart Payments</p>");
    expect(html).toContain("Request dispatched. Restart unverified.");
    expect(html).not.toContain("Approve restart");
  });

  it("offers restart only for a single current finding with no pending review", () => {
    const turn = { ...session.turns[0], kind: "diagnose", approvalIds: [] };
    const diagnosed = { ...session, approvals: [], turns: [turn] };
    expect(render({ session: diagnosed })).toContain("Review restart");
    expect(render({ session: { ...diagnosed, approvals: [approval] } })).not.toContain("Review restart");
    const pending = { ...turn, id: "earlier", kind: "ask", tools: [{
      id: "tool", name: "app_power", mode: "ask", status: "pending_approval", graphRevision: "g", settingsRevision: "r",
      preview: "Start Payments", createdAt: time, expiresAt: approval.expiresAt, actionDigest: "digest",
    }] };
    expect(render({ session: { ...diagnosed, turns: [pending, turn] } })).not.toContain("Review restart");
    const executed = { ...pending, tools: [{ ...pending.tools[0], status: "executed" }] };
    expect(render({ session: { ...diagnosed, turns: [executed] } })).not.toContain("Review restart");
    expect(render({ session: { ...diagnosed, turns: [{ ...turn, artifact: { ...turn.artifact, graphRevision: "old" } }] } }))
      .not.toContain("Review restart");
  });
});
