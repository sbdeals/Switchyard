import { createElement, type KeyboardEvent, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Edge, Node, ReactFlowProps } from "@xyflow/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Service } from "./dokploy";
import type { AiNode } from "./ai-node";

const captured = vi.hoisted(() => ({
  flow: {} as ReactFlowProps,
  mode: "simple" as "simple" | "pro",
  nodes: null as Node[] | null,
  edges: null as Edge[] | null,
  effects: [] as (() => void)[],
}));

vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useEffect: (effect: () => void) => { captured.effects.push(effect); },
}));

vi.mock("@/components/canvas/CanvasResizeFit", () => ({ CanvasResizeFit: () => null }));
vi.mock("@/components/platform/Density", () => ({ useDensity: () => ({ mode: captured.mode }) }));

vi.mock("@xyflow/react", () => ({
  ReactFlow: (props: ReactFlowProps) => {
    captured.flow = props;
    return createElement("div", null, props.children);
  },
  Background: () => null,
  BackgroundVariant: { Dots: "dots" },
  MarkerType: { ArrowClosed: "arrowclosed" },
  Controls: (props: { "aria-label"?: string }) => createElement("div", {
    "data-testid": "canvas-controls",
    "aria-label": props["aria-label"],
  }),
  Panel: ({ children }: { children: ReactNode }) => createElement("div", null, children),
  MiniMap: () => createElement("div", { "data-testid": "minimap" }),
  Handle: () => null,
  Position: { Left: "left", Right: "right" },
  useNodesState: (nodes: Node[]) => {
    captured.nodes ??= nodes;
    return [captured.nodes, (update: Node[] | ((current: Node[]) => Node[])) => {
      captured.nodes = typeof update === "function" ? update(captured.nodes!) : update;
    }, vi.fn()];
  },
  useEdgesState: (edges: Edge[]) => {
    captured.edges ??= edges;
    return [captured.edges, (update: (current: Edge[]) => Edge[]) => {
      captured.edges = update(captured.edges!);
    }, vi.fn()];
  },
}));
vi.mock("@/lib/engines", () => import("./engines"));
vi.mock("@/lib/service-meta", () => import("./service-meta"));
vi.mock("@/lib/service-logo", () => ({
  resolveServiceLogo: () => null,
  useTemplateLogos: () => ({}),
}));
vi.mock("@/components/canvas/ServiceNode", () => import("../components/canvas/ServiceNode"));
vi.mock("@/components/QuickDeployMenu", () => ({ QuickDeployMenu: () => null }));
vi.mock("@/lib/client-actions", () => ({
  lifecycleAction: vi.fn(), appLifecycleAction: vi.fn(), composeLifecycleAction: vi.fn(),
}));

import { FlowCanvas } from "../components/canvas/FlowCanvas";
import { AiModelNode, aiCanvasGraph } from "../components/canvas/AiModelNode";
import { ServiceNode } from "../components/canvas/ServiceNode";
import { HEALTH_META } from "./canvas-flow-display";

const service = {
  id: "demo-service",
  kind: "compose",
  name: "demo",
  status: "done",
  runtime: { health: "degraded", running: 1, total: 2 },
  projectName: "Demo",
  environmentName: "test",
} as Service;

const baseNodeProps = {
  id: service.id, type: "service", selected: false, zIndex: 0, selectable: true,
  deletable: false, draggable: true, isConnectable: false, dragging: false,
  positionAbsoluteX: 0, positionAbsoluteY: 0,
};

function keyboardEvent(key: string, id = service.id, node = true) {
  return {
    key,
    target: {
      classList: { contains: (name: string) => node && name === "react-flow__node" },
      dataset: { id },
    },
    preventDefault: vi.fn(),
  } as unknown as KeyboardEvent<HTMLDivElement>;
}

describe("service canvas accessibility", () => {
  const onSelect = vi.fn();
  let html = "";

  beforeEach(() => {
    onSelect.mockClear();
    captured.mode = "simple";
    captured.nodes = null;
    captured.edges = null;
    captured.effects = [];
    const render = () => renderToStaticMarkup(createElement(FlowCanvas, {
      services: [service], graph: { edges: [], warnings: {} }, matchingIds: new Set([service.id]), onSelect, onDuplicate: vi.fn(), projects: [], onDeployed: vi.fn(), selectedIds: [], onSelectionChange: vi.fn(),
    }));
    render();
    // Main initializes nodes after mount so hydration cannot overwrite saved
    // browser positions. Flush that effect and render its resulting node state.
    expect(captured.flow.nodes).toEqual([]);
    for (const effect of captured.effects.splice(0)) effect();
    html = render();
  });

  it("puts the button name and status detail on the focusable React Flow node", () => {
    const node = captured.flow.nodes![0];
    expect(node.ariaRole).toBe("button");
    expect(node.domAttributes?.["aria-roledescription"]).toBe("Worker service node");
    expect(node.ariaLabel).toBe("demo, Compose, Degraded (1/2 containers running) — open details");
    expect(captured.flow.nodesFocusable).not.toBe(false);
    expect(captured.flow.disableKeyboardA11y).not.toBe(true);
    expect(captured.flow.autoPanOnNodeFocus).not.toBe(false);
    expect(node.className).toContain("focus-visible:!outline-2");
    expect(captured.flow.ariaLabelConfig?.["node.a11yDescription.keyboardDisabled"])
      .toContain("Press Enter or Space to open service details.");
    expect(captured.flow.ariaLabelConfig?.["edge.a11yDescription.default"]).toContain("inspect the connection");
    expect(captured.flow.nodesConnectable).toBe(false);
  });

  it("names the controls group without naming the roleless internal container", () => {
    expect(html).toContain('role="group" aria-label="Canvas controls"><div data-testid="canvas-controls" aria-label=""');
  });

  it("keeps the Tidy up action alongside the accessible canvas controls", () => {
    expect(html).toMatch(/<button[^>]*type="button"[^>]*>.*Tidy up<\/button>/);
    expect(captured.flow.nodesDraggable).toBe(true);
  });

  it("keeps navigation and health in Simple while reserving hints, legend and minimap for Pro", () => {
    const api = { ...service, id: "api", name: "API" };
    const render = () => renderToStaticMarkup(createElement(FlowCanvas, {
      services: [api, service], graph: { edges: [{ source: api.id, target: service.id, kind: "inferred" }], warnings: {} },
      matchingIds: new Set([api.id, service.id]), onSelect, onDuplicate: vi.fn(), projects: [], onDeployed: vi.fn(),
      selectedIds: [], onSelectionChange: vi.fn(),
    }));
    captured.edges = null;
    const simple = render();
    captured.mode = "pro";
    const pro = render();
    for (const label of ["Shift-drag", "Connection legend", 'data-testid="minimap"']) {
      expect(simple).not.toContain(label);
      expect(pro).toContain(label);
    }
    for (const label of ["Canvas controls", "Flow &amp; Health", "Tidy up"]) {
      expect(simple).toContain(label);
      expect(pro).toContain(label);
    }
  });

  it("keeps a selected wire live across refreshes and clears its details when the wire disappears", () => {
    const api = { ...service, name: "API", id: "api", runtime: { health: "running", running: 1, total: 1 } } as Service;
    const render = (target: Service, connected = true) => {
      const paint = () => renderToStaticMarkup(createElement(FlowCanvas, {
        services: [api, target],
        graph: {
          edges: connected ? [{ source: api.id, target: target.id, kind: "reference", variables: ["QUEUE_URL"] }] : [],
          warnings: {},
        },
        matchingIds: new Set([api.id, target.id]), projects: [], onDeployed: vi.fn(),
        selectedIds: [], onSelectionChange: vi.fn(), onDuplicate: vi.fn(), onSelect,
      }));
      paint();
      for (const effect of captured.effects.splice(0)) effect();
      return paint();
    };
    render(service);
    expect(captured.flow.edges![0].ariaLabel).toContain("Event, Degraded");
    expect(captured.flow.nodes!.find((node) => node.id === api.id)?.ariaLabel).toContain("Downstream");
    captured.edges![0].selected = true;
    const recovered = render({ ...service, runtime: api.runtime });
    expect(recovered).toContain('aria-label="Connection details"');
    expect(recovered).toContain("QUEUE_URL");
    expect(captured.flow.edges![0]).toMatchObject({ selected: true, ariaLabel: expect.stringContaining("Event, Healthy") });
    expect(captured.flow.nodes!.find((node) => node.id === api.id)?.ariaLabel).not.toContain("Downstream");
    expect(render(service, false)).not.toContain('aria-label="Connection details"');
  });

  it("does not add another button or tab stop inside the node", () => {
    const html = renderToStaticMarkup(createElement(ServiceNode, {
      ...baseNodeProps, data: { service, logo: null, alerts: [], role: "worker", onSelect },
    }));
    expect(html).not.toContain('role="button"');
    expect(html).not.toContain("tabindex=");
  });

  it("uses a group and separate details/deploy controls for a node with pending changes", () => {
    const pendingService = { ...service, pendingChanges: { count: 2, revision: "revision-1" } };
    const render = () => renderToStaticMarkup(createElement(FlowCanvas, {
      services: [pendingService], graph: { edges: [], warnings: {} }, matchingIds: new Set([service.id]),
      onSelect, onDuplicate: vi.fn(), projects: [], onDeployed: vi.fn(), selectedIds: [], onSelectionChange: vi.fn(),
    }));
    captured.nodes = null;
    captured.effects = [];
    render();
    for (const effect of captured.effects.splice(0)) effect();
    render();
    const node = captured.flow.nodes![0];
    expect(node.ariaRole).toBe("group");
    expect(node.ariaLabel).toContain("2 changes not deployed");
    expect(node.initialHeight).toBeGreaterThan(104);
    const html = renderToStaticMarkup(createElement(ServiceNode, {
      ...baseNodeProps, data: { service: pendingService, logo: null, alerts: [], role: "worker", onSelect },
    }));
    expect(html).toContain(", open service details</span></button>");
    expect(html).toContain("Deploy changes");
    expect(html).toContain("Later");
    const event = keyboardEvent("Enter");
    captured.flow.onKeyDown!(event);
    expect(onSelect).toHaveBeenCalledWith(pendingService);
  });

  it.each(["Enter", " "])("opens the focused service with %j", (key) => {
    const event = keyboardEvent(key);
    captured.flow.onKeyDown!(event);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(service);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  it("leaves arrow movement, other controls, and missing services alone", () => {
    for (const event of [
      keyboardEvent("ArrowRight"),
      keyboardEvent("Escape"),
      keyboardEvent("Enter", service.id, false),
      keyboardEvent("Enter", "missing-service"),
    ]) {
      captured.flow.onKeyDown!(event);
      expect(event.preventDefault).not.toHaveBeenCalled();
    }
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("opens the same service when its node is clicked", () => {
    captured.flow.onNodeClick!({} as never, captured.flow.nodes![0]);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(service);
  });

  it("does not open details via mouse or keyboard behind the bulk action dialog", () => {
    renderToStaticMarkup(createElement(FlowCanvas, {
      services: [service], graph: { edges: [], warnings: {} }, matchingIds: new Set([service.id]),
      onSelect, onDuplicate: vi.fn(), projects: [], onDeployed: vi.fn(), selectedIds: [], onSelectionChange: vi.fn(),
      selectionDisabled: true,
    }));
    captured.flow.onNodeClick!({} as never, captured.flow.nodes![0]);
    captured.flow.onNodeContextMenu!({ preventDefault: vi.fn() } as never, captured.flow.nodes![0]);
    captured.flow.onKeyDown!(keyboardEvent("Enter"));
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("leaves Shift/Ctrl/⌘-click to bulk selection instead of opening details", () => {
    for (const modifier of ["shiftKey", "ctrlKey", "metaKey"]) {
      captured.flow.onNodeClick!({ shiftKey: false, ctrlKey: false, metaKey: false, [modifier]: true } as never, captured.flow.nodes![0]);
    }
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe("AI model canvas", () => {
  const project = { projectId: "p", name: "Demo", environments: [{ environmentId: "e", name: "test" }] };
  const app = { ...service, projectId: "p", environmentId: "e" };
  const model: AiNode = {
    id: "model-1", projectId: "p", environmentId: "e", name: "Local mini",
    providerType: "ollama", endpointUrl: "http://host.docker.internal:11434", defaultModel: "llama3.3:70b",
    hasApiKey: true, position: { x: 450, y: 100 }, connectedServiceIds: [app.id, "gone", "other", "db"],
    lastProbe: { status: "online", reachable: true, latencyMs: 42, checkedAt: "2026-01-01T00:00:00Z", models: ["llama3.3:70b"] },
  };

  it("renders only the selected scope and same-environment application or compose links", () => {
    const graph = aiCanvasGraph([model, { ...model, projectId: "another" }, { ...model, environmentId: "missing" }],
      [project], [app, { ...app, id: "other", environmentId: "staging" }, { ...app, id: "db", kind: "database" } as Service]);
    expect(graph.cards).toHaveLength(1);
    expect(graph.edges).toMatchObject([{ source: app.id, target: "ai:model-1", kind: "ai" }]);
  });

  it.each(["online", "degraded", "offline"] as const)("labels the %s badge, model, scope and latency", (status) => {
    const html = renderToStaticMarkup(createElement(AiModelNode, {
      ...baseNodeProps, id: model.id, type: "ai", selectable: false,
      data: { model: { ...model, lastProbe: { ...model.lastProbe!, status } }, scope: "Demo / test" },
    }));
    expect(html).toContain("Demo / test");
    expect(html).toContain("llama3.3:70b");
    expect(html).toContain("Ollama");
    expect(html).toContain("42ms");
    expect(html.toLowerCase()).toContain(`>${status}</span>`);
  });

  it("opens AI details, draws a visible edge and persists drags without running service actions", () => {
    const onSelectAi = vi.fn(), onSelect = vi.fn(), onMoveAi = vi.fn(), onSelectionChange = vi.fn();
    const render = () => renderToStaticMarkup(createElement(FlowCanvas, {
      services: [app], projects: [project], graph: { edges: [], warnings: {} }, matchingIds: new Set([app.id]),
      onSelect, onSelectionChange, selectedIds: [], onDuplicate: vi.fn(), onDeployed: vi.fn(),
      aiGraph: aiCanvasGraph([model], [project], [app]), allAiNodes: [model], onSelectAi, onMoveAi,
    }));
    captured.nodes = null;
    captured.edges = null;
    captured.effects = [];
    render();
    for (const effect of captured.effects.splice(0)) effect();
    render();
    const node = captured.flow.nodes!.find((n) => n.type === "ai")!;
    expect(node).toMatchObject({ ariaRole: "button", position: model.position, selectable: false });
    expect(node.ariaLabel).toContain("AI model, Demo / test, Ollama, llama3.3:70b, Online, 42ms");
    expect(captured.flow.edges).toMatchObject([{
      source: app.id, target: node.id, type: "flow", style: { stroke: HEALTH_META.healthy.color, opacity: 1 },
      data: { description: "demo is wired to Local mini (llama3.3:70b)", wire: { kind: "ai", health: "healthy" } },
      ariaLabel: "AI, Healthy, demo is wired to Local mini (llama3.3:70b), AI probe · Online (42ms)",
    }]);
    captured.flow.onNodeClick!({} as never, node);
    captured.flow.onKeyDown!(keyboardEvent("Enter", node.id));
    captured.flow.onNodeContextMenu!({ preventDefault: vi.fn() } as never, node);
    expect(onSelectAi.mock.calls).toEqual([[model.id], [model.id], [model.id]]);
    expect(onSelect).not.toHaveBeenCalled();
    captured.flow.onNodesChange!([{ type: "select", id: node.id, selected: true }]);
    expect(onSelectionChange).not.toHaveBeenCalled();
    const position = { x: 1000, y: 200 };
    captured.flow.onNodeDragStop!({} as never, node, [{ ...node, position }]);
    expect(onMoveAi).toHaveBeenCalledExactlyOnceWith(model, position);
  });

  it("keeps AI wire details and remediation actions current across probe refreshes", () => {
    captured.nodes = null;
    captured.edges = null;
    captured.effects = [];
    function render(current: AiNode) {
      const paint = () => renderToStaticMarkup(createElement(FlowCanvas, {
        services: [app], projects: [project], graph: { edges: [], warnings: {} }, matchingIds: new Set([app.id]),
        onSelect: vi.fn(), onSelectionChange: vi.fn(), selectedIds: [], onDuplicate: vi.fn(), onDeployed: vi.fn(),
        aiGraph: aiCanvasGraph([current], [project], [app]), allAiNodes: [current], onSelectAi: vi.fn(),
      }));
      paint();
      for (const effect of captured.effects.splice(0)) effect();
      return paint();
    }
    render(model);
    captured.edges![0].selected = true;
    const failed = render({ ...model, lastProbe: { ...model.lastProbe!, status: "offline", reachable: false } });
    expect(captured.flow.edges![0]).toMatchObject({
      selected: true, style: { stroke: HEALTH_META.error.color }, markerEnd: { color: HEALTH_META.error.color },
      ariaLabel: expect.stringContaining("AI, Error"),
    });
    expect(failed).toContain("AI probe · Offline");
    expect(failed).toContain("Open AI node");
    expect(failed).toContain("Service variables");
    expect(failed).not.toContain(model.endpointUrl);
    expect(render(model)).toContain("AI probe · Online");
    expect(render({ ...model, connectedServiceIds: [] })).not.toContain('aria-label="Connection details"');
  });
});
