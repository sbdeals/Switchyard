import { createElement, type KeyboardEvent, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Edge, Node, NodeProps, ReactFlowProps } from "@xyflow/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Service } from "./dokploy";

const captured = vi.hoisted(() => ({
  flow: {} as ReactFlowProps,
  nodes: null as Node[] | null,
  edges: null as Edge[] | null,
  effects: [] as (() => void)[],
}));

vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useEffect: (effect: () => void) => { captured.effects.push(effect); },
}));

vi.mock("@/components/canvas/CanvasResizeFit", () => ({ CanvasResizeFit: () => null }));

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
  MiniMap: () => null,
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
import { ServiceNode } from "../components/canvas/ServiceNode";

const service = {
  id: "demo-service",
  kind: "compose",
  name: "demo",
  status: "done",
  runtime: { health: "degraded", running: 1, total: 2 },
  projectName: "Demo",
  environmentName: "test",
} as Service;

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
    captured.nodes = null;
    captured.edges = null;
    captured.effects = [];
    const render = () => renderToStaticMarkup(createElement(FlowCanvas, {
      services: [service], graph: { edges: [], warnings: {} }, matchingIds: new Set([service.id]), onSelect, projects: [], onDeployed: vi.fn(), selectedIds: [], onSelectionChange: vi.fn(),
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
  });

  it("names the controls group without naming the roleless internal container", () => {
    expect(html).toContain('role="group" aria-label="Canvas controls"><div data-testid="canvas-controls" aria-label=""');
  });

  it("keeps the Tidy up action alongside the accessible canvas controls", () => {
    expect(html).toMatch(/<button[^>]*type="button"[^>]*>.*Tidy up<\/button>/);
    expect(captured.flow.nodesDraggable).toBe(true);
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
      data: { service, logo: null },
      selected: false,
    } as NodeProps & { data: { service: Service; logo: null } }));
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
      data: { service: pendingService, logo: null, referenceWarnings: [], onSelect }, selected: false,
    } as unknown as Parameters<typeof ServiceNode>[0]));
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

  it("leaves Shift/Ctrl/⌘-click to bulk selection instead of opening details", () => {
    for (const modifier of ["shiftKey", "ctrlKey", "metaKey"]) {
      captured.flow.onNodeClick!({ shiftKey: false, ctrlKey: false, metaKey: false, [modifier]: true } as never, captured.flow.nodes![0]);
    }
    expect(onSelect).not.toHaveBeenCalled();
  });
});
