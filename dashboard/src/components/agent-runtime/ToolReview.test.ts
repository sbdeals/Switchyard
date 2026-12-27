import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession, ApprovalRecord, ToolCallRecord } from "@/lib/agent-runtime/types";
import type { AgentSettings } from "@/lib/agent-runtime/preferences-types";
import { getTool } from "@/lib/agent-runtime/tools/catalog";
import type { UnifiedContextSnapshot } from "@/lib/context-graph/types";
import { AgentConversation } from "./AgentConversation";

// Capture the actual button callbacks and the private field's mount/unmount ref.
type Button = { disabled: boolean; onClick: () => void };
type Attach = (input: { value: string; reportValidity(): boolean }) => () => void;
const ui = vi.hoisted(() => ({
  buttons: [] as Button[], attach: undefined as Attach | undefined, decide: vi.fn(),
  capture(type: unknown, props: unknown) {
    if (type === "button") ui.buttons.push(props as Button);
    if (type === "input") ui.attach = (props as { ref: Attach }).ref;
  },
}));
vi.mock("react/jsx-runtime", async original => {
  const runtime = await original<typeof import("react/jsx-runtime")>();
  const capture = (fn: typeof runtime.jsx): typeof runtime.jsx => (type, props, key) => {
    ui.capture(type, props);
    return fn(type, props, key);
  };
  return { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) };
});
vi.mock("react/jsx-dev-runtime", async original => {
  const runtime = await original<typeof import("react/jsx-dev-runtime")>();
  const jsxDEV: typeof runtime.jsxDEV = (type, props, ...rest) => {
    ui.capture(type, props);
    return runtime.jsxDEV(type, props, ...rest);
  };
  return { ...runtime, jsxDEV };
});

const now = "2026-01-01T00:00:00Z";
const settings: AgentSettings = { name: "Scout", canEdit: true, access: "ask", revision: "a".repeat(64) };
const cursor = { graphRevision: "g", snapshotId: "s", viewId: "v", sequence: 1, policyRevision: "r" };
const graph: UnifiedContextSnapshot = {
  ...cursor, cursor, scope: { projectId: "shop", environmentId: "prod" }, asOf: now,
  services: [], edges: [], logs: [], pendingChanges: { status: "unavailable", count: null },
};
const shell: ToolCallRecord = {
  id: "shell", status: "pending_approval", mode: "ask", name: "run_in_app",
  preview: JSON.stringify({ app: "Orders", command: "echo   '<script>'\n  echo done" }, null, 2),
  actionDigest: "bound", settingsRevision: settings.revision, graphRevision: "g",
  createdAt: now, expiresAt: "2026-01-01T00:10:00Z",
};
const secret: ToolCallRecord = {
  ...shell, id: "private", name: "ask_for_secret", secretField: "API_KEY",
  preview: JSON.stringify({ app: "Orders", name: "API_KEY", why: "Connect" }, null, 2),
};
const session: AgentSession = {
  ...graph.scope, id: "chat", activeDriver: "local-ollama", createdAt: now, updatedAt: now,
  cursor, snapshots: [], resources: [], approvals: [], handoffs: [],
  turns: [{
    id: "turn", cursor, createdAt: now, kind: "ask", prompt: "Inspect Orders", response: "Here is the request.",
    driverId: "local-ollama", source: "builtin", manual: true, approvalIds: [], tools: [shell],
    artifact: { id: "f", kind: "context.read", graphRevision: "g", summary: "", serviceIds: [] },
  }],
};

function render(call = shell, props: Partial<ComponentProps<typeof AgentConversation>> = {}) {
  ui.buttons = [];
  ui.attach = undefined;
  return renderToStaticMarkup(createElement(AgentConversation, {
    drivers: [], graph, settings, session: { ...session, turns: [{ ...session.turns[0], tools: [call] }] },
    projectName: "Shop", environmentLabel: id => id === "prod" ? "Production" : id,
    pendingPrompt: "", progress: "", partial: "", submission: 1, turn: vi.fn(), refresh: vi.fn(),
    disabled: false, decide: ui.decide, ...props,
  }));
}

beforeEach(() => {
  vi.useFakeTimers().setSystemTime(new Date(now));
  ui.decide.mockReset();
});
afterEach(() => { vi.useRealTimers(); });

describe("Tool requests in chat", () => {
  it("shows the shell request after its answer, preserving the exact redacted command as text", () => {
    const html = render();
    expect(html.indexOf("Here is the request.")).toBeLessThan(html.indexOf("Review required"));
    for (const text of ["Manual request", "Shop", "Production", getTool(shell.name).title,
      getTool(shell.name).description, "High risk", "Approve once", "Reject", "overflow-auto", "whitespace-pre-wrap",
      renderToStaticMarkup(shell.preview)]) expect(html).toContain(text);
    expect(html).not.toContain("Fallback");
    expect(html).toContain('aria-label="Command preview"');
    expect(html).toContain(renderToStaticMarkup(JSON.parse(shell.preview).command));
    expect(html).not.toContain("<script>");
    expect(ui.buttons.map(item => item.disabled)).toEqual([false, false]);
    ui.buttons[0].onClick();
    expect(ui.decide.mock.calls).toEqual([[shell, "approve"]]);
  });

  it("keeps file contents visible before approval without interpreting markup or losing the end", () => {
    const preview = JSON.stringify({ file: "index.html", text: " ".repeat(5000) + "</pre><iframe>last line" }, null, 2);
    const html = render({ ...shell, name: "save_owner_file", preview }, {
      graph: { ...graph, scope: { projectId: "shop" } },
    });
    expect(html).toContain("All environments");
    expect(html).toContain(renderToStaticMarkup(preview));
    expect(html).not.toContain("<iframe>");
    expect(html.indexOf("last line")).toBeLessThan(html.indexOf("Approve once"));
  });

  it("shows each outcome and separates a dispatched request from a confirmed execution", () => {
    const tools = (["denied", "rejected", "approved", "executed", "failed"] as const).map(status => ({
      ...shell, id: status, status, preview: "", mode: status === "denied" ? "deny" as const : "allow" as const,
      output: "<button>retry</button>",
    }));
    const html = render(shell, { session: { ...session, turns: [{ ...session.turns[0], tools }] } });
    for (const text of ["Denied", "Rejected", "Execution unconfirmed", "Executed", "Failed", "Allow", "Deny"]) {
      expect(html).toContain(text);
    }
    expect(html.match(/&lt;button&gt;retry/g)).toHaveLength(tools.length);
    expect(html).not.toContain("data-agent-review");
    expect(html).not.toContain('aria-label="Tool input"');
    expect(ui.buttons).toEqual([]);
  });

  it.each([
    ["denied by rule", { settings: { ...settings, access: "full", toolRules: { run_in_app: "deny" } } }],
    ["permission mismatch", { settings: { ...settings, access: "full" } }],
    ["read only", { settings: { ...settings, canEdit: false } }],
    ["driver changed", { session: { ...session, activeDriver: "builtin" } }],
    ["settings changed", { settings: { ...settings, revision: "b".repeat(64) } }],
    ["project changed", { graph: { ...graph, graphRevision: "new" } }],
  ] as const)("keeps rejection available when approval is blocked (%s)", (_, props) => {
    render(shell, props);
    expect(ui.buttons.map(item => item.disabled)).toEqual([true, false]);
    ui.buttons.forEach(button => button.onClick());
    expect(ui.decide.mock.calls).toEqual([[shell, "reject"]]);
  });

  it("blocks both decisions when busy or expired and checks expiry again on click", () => {
    render(shell, { disabled: true });
    expect(ui.buttons.every(button => button.disabled)).toBe(true);
    ui.buttons.forEach(button => button.onClick());
    render();
    vi.setSystemTime(new Date(shell.expiresAt));
    ui.buttons.forEach(button => button.onClick());
    expect(ui.decide).not.toHaveBeenCalled();
    expect(render()).toContain("Expired.");
    expect(ui.buttons.map(item => item.disabled)).toEqual([true, true]);
  });

  it("does not revive an old request after switching back to its original driver", () => {
    const handoff = {
      version: 1 as const, sessionId: session.id, scope: graph.scope, cursor, summary: [], openArtifacts: [],
      pendingApprovalIds: [], digest: "handoff",
    };
    const html = render(shell, { session: { ...session, handoffs: [
      { ...handoff, fromDriver: "local-ollama", toDriver: "builtin", createdAt: "2026-01-01T00:01:00Z" },
      { ...handoff, fromDriver: "builtin", toDriver: "local-ollama", createdAt: "2026-01-01T00:02:00Z" },
    ] } });
    expect(html).toContain("The driver changed.");
    expect(ui.buttons.map(item => item.disabled)).toEqual([true, false]);
  });

  it("allows rejection of a legacy restart when the corresponding tool is denied", () => {
    const approval: ApprovalRecord = {
      id: "restart", actionDigest: "a", status: "pending_approval", createdAt: now, expiresAt: shell.expiresAt,
      action: {
        kind: "service.restart", targetId: "orders", targetName: "Orders", risk: "medium", graphRevision: "g",
        environmentId: "prod", stateVersion: "1", idempotencyKey: "restart", diff: "Stop and start",
      },
    };
    render(shell, {
      session: { ...session, approvals: [approval], turns: [] },
      settings: { ...settings, access: "full", toolRules: { app_power: "deny" } },
    });
    expect(ui.buttons.map(item => item.disabled)).toEqual([true, false]);
    ui.buttons.forEach(button => button.onClick());
    expect(ui.decide.mock.calls).toEqual([[approval, "reject"]]);
  });
});

describe("Private tool answers", () => {
  it("requires the private value even with automatic permission and discloses deployment", () => {
    const html = render({ ...secret, mode: "allow" }, { settings: { ...settings, access: "full" } });
    expect(html).toContain("Save and deploy");
    expect(html).toContain('type="password"');
    ui.buttons[0].onClick();
    expect(ui.decide).not.toHaveBeenCalled();
  });

  it("sends exactly one untrimmed value and clears it before dispatch", () => {
    const html = render(secret);
    expect(html).toContain('type="password"');
    expect(html).toContain("Private value for");
    expect(html).toContain("API_KEY");
    expect(html).toContain('pattern=".*\\S.*"');
    const input = { value: "", reportValidity: () => !!input.value.trim() };
    ui.attach!(input);
    ui.buttons[0].onClick();
    expect(ui.decide).not.toHaveBeenCalled();
    input.value = "  private value  ";
    ui.decide.mockImplementationOnce(() => expect(input.value).toBe(""));
    ui.buttons[0].onClick();
    expect(ui.decide.mock.calls).toEqual([[secret, "approve", { API_KEY: "  private value  " }]]);
    expect(render({ ...secret, status: "executed" })).not.toContain("private value");
    expect(ui.attach).toBeUndefined();
  });

  it("discards private input on rejection, expiry and unmount", () => {
    for (const event of ["reject", "unmount", "expire"]) {
      render(secret);
      const input = { value: "discard", reportValidity: () => true };
      const unmount = ui.attach!(input);
      if (event === "reject") ui.buttons[1].onClick();
      else if (event === "unmount") unmount();
      else {
        vi.setSystemTime(new Date(secret.expiresAt));
        ui.buttons[0].onClick();
      }
      expect(input.value).toBe("");
    }
    expect(ui.decide.mock.calls).toEqual([[secret, "reject"]]);
  });

  it("never requests secret values for another tool, a missing field or stale settings", () => {
    for (const call of [{ ...shell, secretField: "TOKEN" }, { ...secret, secretField: undefined },
      { ...secret, settingsRevision: "old" }]) {
      expect(render(call)).not.toContain('type="password"');
      expect(ui.buttons[0].disabled).toBe(true);
      ui.buttons[0].onClick();
    }
    expect(ui.decide).not.toHaveBeenCalled();
  });
});
