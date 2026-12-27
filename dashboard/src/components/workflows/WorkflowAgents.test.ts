import { Children, createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DriverOption } from "@/components/agent-runtime/DriverPicker";
import type { AiNode } from "@/lib/ai-node";
import { WorkflowAgents } from "./WorkflowAgents";
import { WorkflowStudio } from "./WorkflowStudio";
import { WorkflowTabs } from "./WorkflowTabs";

const ui = vi.hoisted(() => ({
  query: new URLSearchParams(), states: [] as unknown[], index: 0, effects: [] as (() => void | (() => void))[],
  fetch: vi.fn(), onReview: vi.fn(), onAccessLost: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useSearchParams: () => ui.query }));
vi.mock("react", async original => {
  const state = (initial: unknown) => {
    const index = ui.index++;
    if (!(index in ui.states)) ui.states[index] = initial;
    return [ui.states[index], (value: unknown) => {
      ui.states[index] = typeof value === "function" ? value(ui.states[index]) : value;
    }];
  };
  return {
    ...await original<typeof import("react")>(),
    useEffect: (effect: () => void | (() => void)) => ui.effects.push(effect),
    useRef: (initial: unknown) => state({ current: initial })[0],
    useState: state,
  };
});

const drivers: DriverOption[] = [
  { id: "codex-cli", name: "Codex CLI", authMode: "subscription", available: true,
    detail: "", authDescription: "", capabilities: ["plan.propose"] },
  { id: "claude-code", name: "Claude Code", authMode: "subscription", available: false,
    detail: "", authDescription: "", capabilities: ["plan.propose"] },
];
const node: AiNode = {
  id: "local", projectId: "project", environmentId: "env", name: "My model", defaultModel: "model",
  endpointUrl: "https://provider.test", providerType: "openai-compatible", connectedServiceIds: ["private-service"],
  hasApiKey: true,
};
const workflow = {
  name: "Weekday check", trigger: { type: "cron", expression: "0 9 * * 1-5" },
  steps: [{ type: "internal", action: "record", field: "priority" }],
};

interface Control {
  children?: ReactNode;
  value?: string;
  disabled?: boolean;
  onClick?: () => void;
  onChange?: (event: { target: { value: string } }) => void;
}

function controls(element: ReactNode, tag: string): Control[] {
  if (!isValidElement<Control>(element)) return [];
  if (element.type === tag) return [element.props];
  return Children.toArray(element.props.children).flatMap(child => controls(child, tag));
}

function panel() {
  ui.index = 0;
  ui.effects = [];
  const element = WorkflowAgents({ busy: false, onReview: ui.onReview, onAccessLost: ui.onAccessLost });
  return {
    html: renderToStaticMarkup(element),
    select: (value: string) => controls(element, "select")[0].onChange!({ target: { value } }),
    describe: (value: string) => controls(element, "textarea")[0].onChange!({ target: { value } }),
    button: (label: string) => controls(element, "button").find(button => Children.toArray(button.children).includes(label))!,
  };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

async function mount() {
  ui.fetch.mockResolvedValueOnce(Response.json({ drivers }))
    .mockResolvedValueOnce(Response.json({ nodes: [{ ...node, apiKey: "private-key" }] }));
  expect(panel().html).toContain("Checking connections");
  ui.effects[0]();
  await settle();
}

beforeEach(() => {
  ui.query = new URLSearchParams();
  ui.states = [];
  ui.index = 0;
  ui.effects = [];
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.stubGlobal("fetch", ui.fetch);
});

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("Workflow Studio agents", () => {
  it("shows the workspace default before drafting and requires a new choice after refresh", async () => {
    const id = "ai-" + "a".repeat(32);
    const preference = { ...drivers[0], id, detail: "provider.example.test", name: "Shared AI", authMode: "custom" };
    for (const first of [true, false]) {
      ui.fetch.mockResolvedValueOnce(Response.json({ drivers, preference }))
        .mockResolvedValueOnce(Response.json({ nodes: [] }));
      panel();
      ui.effects[0]();
      await settle();
      const view = panel();
      expect(view.html).toContain("Shared AI");
      expect(view.html.includes("provider.example.test")).toBe(first);
      if (first) view.button("Refresh").onClick!();
    }
  });

  it.each(["agents", "builder", "unknown"])("uses the linkable tab for %s and keeps keyboard focus on the selected tab", tab => {
    ui.query.set("tab", tab);
    const html = renderToStaticMarkup(createElement(WorkflowStudio));
    expect(html).toContain('role="tablist" aria-label="Workflow studio"');
    expect(html).toContain('aria-selected="true" aria-controls="panel-' + (tab === "agents" ? tab : "builder") + '" tabindex="0"');
    expect(html).toContain('aria-labelledby="tab-agents" id="panel-agents"');
    expect(html.includes('id="workflow-agents"')).toBe(tab === "agents");
    expect(html.includes('id="workflow-editor"')).toBe(tab !== "agents");
  });

  it("supports keyboard tab switching without discarding other query parameters or reopening the old anchor", () => {
    const pushState = vi.fn();
    vi.stubGlobal("window", { location: { href: "https://dashboard.test/workflows?filter=active#simulator" }, history: { pushState } });
    const tabs = WorkflowTabs({ current: "builder" });
    const focus = vi.fn();
    const event = { key: "ArrowRight", preventDefault: vi.fn(), currentTarget: { querySelectorAll: () => [{}, { focus }] } };
    tabs.props.onKeyDown(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalledOnce();
    expect(pushState.mock.calls[0][2].href).toBe("https://dashboard.test/workflows?filter=active&tab=agents");
  });

  it("lists both agent families and distinguishes launcher detection from login and availability", async () => {
    await mount();
    const view = panel();
    expect(view.html).toContain("OpenAI Codex CLI");
    expect(view.html).toContain("Claude Code");
    expect(view.html).toContain("My model");
    expect(view.html).toContain("/?tool=ai");
    expect(view.html).toContain("Copy prompt");
    expect(view.html).toContain("POST /api/workflows/dry-run");
    expect(view.html).toContain("PUT /api/workflows/{id}");
    expect(view.html).toContain("POST /api/workflows/{id}/run");
    view.select("claude-code");
    expect(panel().html).toContain("Unavailable on this server");
    expect(panel().html).toContain("SWITCHYARD_AGENT_CLI_USER_ID");
    expect(panel().html).toContain("SWITCHYARD_AGENT_CLI_DIR");
    panel().select("codex-cli");
    expect(panel().html).toContain("Login checked on use");
    expect(ui.fetch.mock.calls.map(([path]) => path)).toEqual(["/api/agent-drivers", "/api/ai-nodes"]);
  });

  it.each(["drivers", "nodes"])("keeps other connections available when %s cannot load", async unavailable => {
    const failed = Response.json({ error: "private details" }, { status: 503 });
    ui.fetch.mockResolvedValueOnce(unavailable === "drivers" ? failed : Response.json({ drivers }))
      .mockResolvedValueOnce(unavailable === "nodes" ? failed : Response.json({ nodes: [node] }));
    panel();
    ui.effects[0]();
    await settle();
    const view = panel();
    expect(view.html).toContain("Some connections could not load");
    expect(view.html).toContain(unavailable === "drivers" ? "My model" : "OpenAI Codex CLI");
    expect(view.html).not.toContain("private details");
    expect(ui.onAccessLost).not.toHaveBeenCalled();
  });

  it("tests just the selected provider, then sends only the goal and connection identity for explicit review", async () => {
    await mount();
    panel().select(JSON.stringify([node.id, node.projectId, node.environmentId]));
    const selected = panel();
    expect(selected.html).toContain("Saved · Not tested");
    expect(selected.html).toContain("API key saved");
    expect(selected.html).not.toMatch(/private-key|private-service/);
    ui.fetch.mockResolvedValueOnce(Response.json({ status: "online" }));
    selected.button("Test connection").onClick!();
    await settle();
    expect(ui.fetch.mock.calls[2][0]).toBe("/api/ai-nodes/local/probe?projectId=project&environmentId=env");
    expect(panel().html).toContain("Online at last check");
    const goal = "Check the queue weekly";
    panel().describe(goal);
    ui.fetch.mockResolvedValueOnce(Response.json({ workflow }));
    panel().button("Create draft").onClick!();
    await settle();
    const [path, init] = ui.fetch.mock.calls[3];
    expect(path).toBe("/api/workflows/agents/draft");
    expect(JSON.parse(init.body)).toEqual({
      goal, nodeId: node.id, projectId: node.projectId, environmentId: node.environmentId,
      endpointUrl: node.endpointUrl, defaultModel: node.defaultModel, providerType: node.providerType,
    });
    expect(ui.onReview).not.toHaveBeenCalled();
    panel().button("Review in builder").onClick!();
    expect(ui.onReview).toHaveBeenCalledExactlyOnceWith(workflow, "");
    expect(ui.fetch).toHaveBeenCalledTimes(4);
  });

  it("withholds connections after a permission failure", async () => {
    ui.fetch.mockResolvedValueOnce(Response.json({ error: "private" }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ nodes: [node] }));
    panel();
    ui.effects[0]();
    await settle();
    expect(ui.onAccessLost).toHaveBeenCalledExactlyOnceWith(403);
    expect(panel().html).not.toMatch(/private|My model/);
  });
});
