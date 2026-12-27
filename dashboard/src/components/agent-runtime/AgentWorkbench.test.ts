import { Children, createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession, ApprovalRecord } from "@/lib/agent-runtime/types";
import type { UnifiedContextSnapshot } from "@/lib/context-graph/types";
import { setSessionExpired } from "@/lib/session-expiry";
import { AgentWorkbench } from "./AgentWorkbench";
import { ContextGraphSummary } from "./ContextGraphSummary";
import { ApprovalCard } from "./ApprovalCard";

interface Control {
  children?: ReactNode;
  disabled?: boolean;
  "aria-label"?: string;
  onClick?: () => void;
  onChange?: (event: { target: { value: string } }) => void;
  onSubmit?: (event: { preventDefault(): void; currentTarget: { reset(): void } }) => Promise<void>;
}

// Follow the dashboard's server-rendered Vitest convention. Retain state and
// invoke the real component callbacks, including apiFetch and request locking.
const ui = vi.hoisted(() => ({
  state: [] as unknown[], index: 0, controls: [] as Control[],
  effects: [] as (() => void | (() => void))[], refreshWorkspace: vi.fn(), fetch: vi.fn(),
}));
vi.mock("@/components/use-focus-trap", () => ({ useDialogFocus: () => () => {} }));
vi.mock("@/lib/workspace-refresh", () => ({ refreshWorkspace: ui.refreshWorkspace }));
vi.mock("react", async (original) => {
  function state(initial: unknown) {
    const index = ui.index++;
    if (!(index in ui.state)) ui.state[index] = typeof initial === "function" ? initial() : initial;
    return [ui.state[index], (value: unknown) => {
      ui.state[index] = typeof value === "function" ? value(ui.state[index]) : value;
    }];
  }
  return {
    ...await original<typeof import("react")>(),
    useState: state,
    useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
    useRef: (value: unknown) => state({ current: value })[0],
    useEffect: (effect: () => void | (() => void)) => ui.effects.push(effect),
  };
});
vi.mock("react/jsx-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-runtime")>();
  const capture = (fn: typeof runtime.jsx): typeof runtime.jsx => (type, props, key) => {
    if (typeof type === "string") ui.controls.push(props as Control);
    return fn(type, props, key);
  };
  return { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) };
});
vi.mock("react/jsx-dev-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-dev-runtime")>();
  const jsxDEV: typeof runtime.jsxDEV = (type, props, ...rest) => {
    if (typeof type === "string") ui.controls.push(props as Control);
    return runtime.jsxDEV(type, props, ...rest);
  };
  return { ...runtime, jsxDEV };
});

const project = { projectId: "p", name: "Project", environments: [{ environmentId: "prod", name: "Production" }] };
const cursor = { graphRevision: "1234567890abcdef", snapshotId: "x", viewId: "view", sequence: 1, policyRevision: "v1" };
const now = "2026-01-01T00:00:00Z";
const graph: UnifiedContextSnapshot = {
  ...cursor, cursor, scope: { projectId: "p" }, asOf: now,
  services: [{
    trust: "data-only", serviceId: "svc", name: "Web", appName: "web", environmentId: "prod", kind: "application", status: "error",
    health: "degraded", domains: [], deployments: [], sourceType: null, dockerImage: null,
    pending: { status: "unavailable", count: null },
    envShape: [{ key: "TOKEN", scope: "project", isSecretLikely: true, isPresent: true, maskedPreview: "[REDACTED]" }],
  }],
  pendingChanges: { status: "unavailable", count: null }, edges: [], logs: [],
};
const approval: ApprovalRecord = {
  id: "gate", status: "pending_approval", createdAt: now, expiresAt: "2099-01-01T00:00:00Z", actionDigest: "digest",
  action: {
    kind: "service.deploy", graphRevision: graph.graphRevision, idempotencyKey: "operation", stateVersion: "v1",
    targetName: "Web", targetId: "svc", environmentId: "prod", risk: "high", diff: "- Web stopped\n+ Deploy current settings",
  },
};
const session: AgentSession = {
  id: "s", activeDriver: "codex-cli", projectId: "p", cursor, createdAt: now, updatedAt: now, snapshots: [cursor],
  approvals: [approval], handoffs: [], resources: [],
  turns: [{
    id: "t", prompt: "Help Web", response: "Inspect deployment", createdAt: now, source: "builtin", kind: "plan",
    driverId: "codex-cli", cursor, approvalIds: [approval.id],
    artifact: { id: "a", graphRevision: graph.graphRevision, serviceIds: ["svc"], kind: "plan.propose", summary: "Review" },
  }],
};
const onClose = vi.fn();
function render(element: ReactNode = createElement(AgentWorkbench, { projects: [project], selectedProjectId: "p", onClose })) {
  ui.index = 0;
  ui.effects = [];
  ui.controls = [];
  return renderToStaticMarkup(element);
}

function control(label: string) {
  const result = ui.controls.find((item) => item["aria-label"] === label
    || Children.toArray(item.children).filter((child) => typeof child === "string").join("").trim() === label);
  if (!result) throw new Error(`Missing control ${label}`);
  return result;
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const posts = () => ui.fetch.mock.calls.filter(([, init]) => init.method === "POST")
  .map(([url, init]) => [url, JSON.parse(init.body)]);
let cleanup: void | (() => void);

async function mount(sessions: AgentSession[] = [session], snapshot = graph, environmentId?: string, preference?: unknown) {
  if (environmentId) {
    render();
    control("Agent environment").onChange!({ target: { value: environmentId } });
  }
  ui.fetch.mockImplementationOnce(async () => Response.json({ drivers: [
    { id: "codex-cli", name: "Codex CLI", authMode: "subscription" },
    { id: "claude-code", name: "Claude Code", authMode: "subscription" },
    { id: "local-ollama", name: "Local Ollama", authMode: "local" },
  ] })).mockImplementationOnce(async () => Response.json({ sessions, preference }))
    .mockImplementationOnce(async () => Response.json(snapshot));
  expect(render()).toContain("Loading workbench");
  cleanup = ui.effects[0]();
  await settle();
  return render();
}

beforeEach(() => {
  ui.state = [];
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(now));
  vi.stubGlobal("fetch", ui.fetch);
});
afterEach(() => {
  setSessionExpired(false);
  cleanup?.();
  cleanup = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Agent Workbench", () => {
  it("pins a new session to the displayed project model and keeps the local analyzer available", async () => {
    const id = "ai-" + "a".repeat(32);
    const html = await mount([], graph, undefined, { id, name: "My workstation", authMode: "custom" });
    expect(html).toContain("My workstation");
    expect(html).toContain("Built-in analyzer");
    const result = { session: { ...session, activeDriver: id, approvals: [] }, snapshot: graph };
    ui.fetch.mockResolvedValueOnce(Response.json(result)).mockResolvedValueOnce(Response.json(result));
    control("Diagnose Issues").onClick!();
    await settle();
    expect(posts()).toEqual([
      ["/api/agent-sessions", { projectId: "p", driverId: id }],
      ["/api/agent-sessions/s/turns", { kind: "diagnose", expectedDriverId: id }],
    ]);
  });

  it("waits for an explicit project in a multi-project workspace", () => {
    const html = render(createElement(AgentWorkbench, {
      projects: [project, { ...project, projectId: "other" }], selectedProjectId: null, onClose,
    }));
    expect(html).toContain("Choose a project");
    expect(ui.effects).toHaveLength(0);
    control("Close agent workbench").onClick!();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("restores the conversation and requires an explicit handoff before sending to a new driver", async () => {
    const html = await mount();
    expect(html).toContain('role="dialog" aria-modal="true"');
    expect(html).toContain("Inspect deployment");
    expect(html).toContain("Built-in analyzer");
    expect(html).toContain("Each turn may send your redacted question");
    expect(html).toContain("subscription");
    expect(posts()).toEqual([]);
    expect(control("Switch Driver").disabled).toBe(true);
    control("Agent driver").onChange!({ target: { value: "local-ollama" } });
    expect(render()).toContain("Codex CLI is active");
    expect(control("Send").disabled).toBe(true);
    ui.fetch.mockResolvedValueOnce(Response.json({ session: {
      ...session, activeDriver: "local-ollama",
      handoffs: [{ fromDriver: "codex-cli", toDriver: "local-ollama", createdAt: now, digest: "immutable" }],
    } }));
    control("Switch Driver").onClick!();
    await settle();
    expect(posts()).toEqual([["/api/agent-sessions/s/handoff", { driverId: "local-ollama", expectedDriverId: "codex-cli" }]]);
    const switched = render();
    expect(switched).toContain("1 handoff");
    expect(switched).toContain("Codex CLI → Local Ollama");
    expect(switched).toContain("Approval Queue");
    expect(control("Send").disabled).toBe(false);
  });

  it("starts on demand with the chosen driver and diagnoses without any approval request", async () => {
    const html = await mount([]);
    expect(html).toContain("Inspect Topology");
    expect(html).toContain("Plan Changes");
    expect(posts()).toEqual([]);
    control("Agent driver").onChange!({ target: { value: "claude-code" } });
    render();
    const result = { session: { ...session, activeDriver: "claude-code", approvals: [] }, snapshot: graph };
    ui.fetch.mockResolvedValueOnce(Response.json(result)).mockResolvedValueOnce(Response.json(result));
    control("Diagnose Issues").onClick!();
    await settle();
    expect(posts()).toEqual([
      ["/api/agent-sessions", { projectId: "p", driverId: "claude-code" }],
      ["/api/agent-sessions/s/turns", { kind: "diagnose", expectedDriverId: "claude-code" }],
    ]);
    for (const [, init] of ui.fetch.mock.calls) {
      expect(init).toMatchObject({ cache: "no-store", mode: "same-origin", redirect: "error" });
    }
  });

  it("stops before sending a first prompt to an unexpected session or driver", async () => {
    await mount([]);
    ui.fetch.mockResolvedValueOnce(Response.json({ session: { ...session, activeDriver: "claude-code" } }));
    control("Inspect Topology").onClick!();
    await settle();
    expect(posts()).toEqual([["/api/agent-sessions", { projectId: "p", driverId: "codex-cli" }]]);
    expect(render()).toContain("Reload session");
  });

  it("cancels the first turn when access changes while the session is being created", async () => {
    await mount([]);
    let finish!: (reply: Response) => void;
    ui.fetch.mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }));
    control("Inspect Topology").onClick!();
    cleanup?.(); // Workbench unmounted after a membership change.
    expect(ui.fetch.mock.calls.at(-1)?.[1].signal.aborted).toBe(true);
    finish(Response.json({ session, snapshot: graph }));
    await settle();
    expect(posts()).toEqual([["/api/agent-sessions", { projectId: "p", driverId: "codex-cli" }]]);
  });

  it("does not accept another session's turn even in the same project", async () => {
    await mount();
    ui.fetch.mockResolvedValueOnce(Response.json({ session: { ...session, id: "other" } }));
    control("Inspect Topology").onClick!();
    await settle();
    const html = render();
    expect(html).toContain("Reload session");
    expect(html).not.toContain("Approval Queue");
  });

  it("keeps the chosen destination when a refresh discovers a handoff in another tab", async () => {
    await mount();
    control("Refresh context graph").onClick!();
    cleanup?.();
    ui.fetch.mockResolvedValueOnce(Response.json({ drivers: [
      { id: "codex-cli", name: "Codex CLI" }, { id: "claude-code", name: "Claude Code" },
    ] })).mockResolvedValueOnce(Response.json({ sessions: [{ ...session, activeDriver: "claude-code" }] }))
      .mockResolvedValueOnce(Response.json(graph));
    render();
    cleanup = ui.effects[0]();
    await settle();
    expect(render()).toContain("Claude Code is active");
    expect(control("Send").disabled).toBe(true);
    expect(posts()).toEqual([]);
  });

  it("hides the workbench on authentication expiry even during an unrelated workspace poll", async () => {
    await mount();
    setSessionExpired(true);
    const html = render();
    expect(html).toContain("Session expired");
    expect(html).not.toContain("Inspect deployment");
    expect(html).not.toContain("Approval Queue");
  });

  it("discards a revoked environment instead of silently broadening to all environments", async () => {
    await mount();
    control("Agent environment").onChange!({ target: { value: "prod" } });
    const html = render(createElement(AgentWorkbench, {
      projects: [{ ...project, environments: [] }], selectedProjectId: "p", onClose,
    }));
    expect(html).toContain("This environment is unavailable");
    expect(html).toContain("View all environments");
    expect(html).not.toContain("Inspect deployment");
    expect(ui.effects).toHaveLength(0);
  });

  it("renders model text, service metadata and approval diffs as escaped text", async () => {
    const payload = '<img src="x" onerror="alert(1)">';
    const html = await mount([{
      ...session,
      turns: [{ ...session.turns[0], prompt: payload, response: payload }],
      approvals: [{ ...approval, action: { ...approval.action, targetName: payload, diff: payload } }],
    }], { ...graph, services: [{ ...graph.services[0], name: payload }] });
    expect(html).not.toContain("<img");
    expect(html.match(/&lt;img/g)?.length).toBeGreaterThanOrEqual(5);
  });

  it("plans a variable reference by name without sending values or executing a change", async () => {
    await mount();
    control("Plan Changes").onClick!();
    render();
    control("Proposed action").onChange!({ target: { value: "env.update" } });
    control("Target service").onChange!({ target: { value: "svc" } });
    const html = render();
    expect(html).toContain("project.TOKEN");
    expect(html).not.toContain("[REDACTED]");
    vi.stubGlobal("FormData", class extends FormData {
      constructor() {
        super();
        this.set("envKey", "AUTH");
        this.set("reference", "project.TOKEN");
        this.set("prompt", "Link the shared variable");
      }
    });
    ui.fetch.mockResolvedValueOnce(Response.json({ session, snapshot: graph }));
    await ui.controls.find((item) => item.onSubmit)!.onSubmit!({ preventDefault() {}, currentTarget: { reset() {} } });
    expect(posts()).toEqual([["/api/agent-sessions/s/turns", {
      kind: "plan", action: "env.update", expectedDriverId: "codex-cli", targetServiceId: "svc",
      envKey: "AUTH", referenceScope: "project", referenceKey: "TOKEN", prompt: "Link the shared variable",
    }]]);
  });

  it.each(["executed", "rejected", "failed"])("submits one bound decision and shows the %s outcome", async (status) => {
    const html = await mount();
    expect(html).toContain('<bdi>Production</bdi> / <strong dir="auto">Web</strong>');
    expect(html).toContain("Environment ID <code>prod</code> · Target ID <code>svc</code>");
    expect(html).toContain("aria-describedby=");
    expect(html).toContain("high risk");
    expect(html).toContain(approval.action.diff);
    const approve = status !== "rejected";
    ui.fetch.mockResolvedValueOnce(Response.json({ session: { ...session, approvals: [{ ...approval, status }] } }))
      .mockResolvedValueOnce(Response.json(graph));
    const decide = control(approve ? "Approve & Execute" : "Reject").onClick!;
    decide();
    decide();
    await settle();
    expect(posts()).toEqual([["/api/agent-sessions/s/approvals/gate", {
      decision: approve ? "approve" : "reject", actionDigest: "digest",
    }]]);
    expect(ui.refreshWorkspace).toHaveBeenCalledTimes(approve ? 1 : 0);
    const result = render();
    expect(result).not.toContain("Approval Queue");
    expect(result).toContain(status);
    if (status === "failed") expect(result).toContain('role="alert"');
  });

  it("warns about a claimed action with no confirmed execution result", async () => {
    const html = await mount([{ ...session, approvals: [{ ...approval, status: "approved" }] }]);
    expect(html).toContain("Execution unconfirmed");
    expect(html).not.toContain("Approve &amp; Execute");
  });

  it("does not re-enable a submitted approval when the response is stale", async () => {
    await mount();
    ui.fetch.mockResolvedValueOnce(Response.json({ session }));
    control("Approve & Execute").onClick!();
    await settle();
    const html = render();
    expect(html).toContain("Reload to check the outcome");
    expect(html).not.toContain("Approval Queue");
    expect(posts()).toHaveLength(1);
  });

  it("conceals upstream diagnostics and warns about an interrupted decision", async () => {
    await mount();
    ui.fetch.mockResolvedValueOnce(Response.json({ error: "Error: canary" }, { status: 502 }));
    control("Approve & Execute").onClick!();
    await settle();
    const html = render();
    expect(html).not.toContain("canary");
    expect(html).toContain("Reload to check the outcome");
    expect(html).not.toContain("Approval Queue");
  });

  it.each([403, 409])("hides the session and stale approvals after HTTP %s", async (status) => {
    await mount();
    ui.fetch.mockResolvedValueOnce(Response.json({ error: "Cannot approve." }, { status }));
    control("Approve & Execute").onClick!();
    await settle();
    const html = render();
    expect(html).toContain("Cannot approve.");
    expect(html).toContain("Reload session");
    expect(html).not.toContain("Approval Queue");
  });

  it.each([
    { ...graph, services: [{ ...graph.services[0], env: "TOKEN=canary" }] },
    { ...graph, services: [{ ...graph.services[0], trust: undefined }] },
    { ...graph, services: [{ ...graph.services[0], buildSecrets: "TOKEN=canary" }] },
    { ...graph, services: [{ ...graph.services[0], envShape: [{ ...graph.services[0].envShape[0], key: "TOKEN=canary" }] }] },
    { ...graph, scope: { projectId: "foreign" } },
  ])("does not render a mismatched scope or unmasked environment", async (snapshot) => {
    const html = await mount([session], snapshot);
    expect(html).toContain("Could not load the workbench.");
    expect(html).not.toContain("canary");
    expect(html).not.toContain("Inspect deployment");
  });

  it.each([
    { ...session, id: "../wrong-path" },
    { ...session, approvals: [{ ...approval, id: "gate?wrong-path" }] },
    { ...session, environmentId: "other" },
  ])("rejects session scopes and paths outside the selected context", async (item) => {
    const html = await mount([item]);
    expect(html).toContain("Could not load the workbench.");
    expect(html).not.toContain("Approval Queue");
  });

  it.each(["approval", "service"])("checks the environment of each %s within a scoped response", async (kind) => {
    const scope = { projectId: "p", environmentId: "prod" };
    const html = await mount([{
      ...session, ...scope, approvals: [{
        ...approval, action: { ...approval.action, environmentId: kind === "approval" ? "foreign" : "prod" },
      }],
    }], {
      ...graph, scope, services: [{ ...graph.services[0], environmentId: kind === "service" ? "foreign" : "prod" }],
    }, scope.environmentId);
    expect(html).toContain("Could not load the workbench.");
    expect(html).not.toContain("Approval Queue");
  });
});

describe("Context graph and approval controls", () => {
  it("exposes refresh, an expandable revision and unknown pending state", () => {
    const onRefresh = vi.fn();
    const html = render(createElement(ContextGraphSummary, { graph, onRefresh, disabled: false }));
    for (const label of ["<details", graph.graphRevision, "1 service", "0 edges", "Pending changes unavailable", "Env redaction verified"]) {
      expect(html).toContain(label);
    }
    control("Refresh context graph").onClick!();
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it.each([false, true])("blocks expired or stale execution (expired=%s)", (expired) => {
    render(createElement(ApprovalCard, {
      approval: expired ? { ...approval, expiresAt: now } : approval,
      environmentName: "Production", disabled: false, stale: !expired, onDecision: vi.fn(),
    }));
    expect(control("Approve & Execute").disabled).toBe(true);
    expect(control("Reject").disabled).toBe(expired);
  });

  it("checks expiry at click time even when a background tab delays timers", () => {
    const onDecision = vi.fn();
    render(createElement(ApprovalCard, {
      approval, environmentName: "Production", disabled: false, stale: false, onDecision,
    }));
    vi.setSystemTime(new Date(approval.expiresAt));
    control("Approve & Execute").onClick!();
    control("Reject").onClick!();
    expect(onDecision).not.toHaveBeenCalled();
  });
});
