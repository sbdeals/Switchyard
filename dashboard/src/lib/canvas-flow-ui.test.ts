import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type EdgeProps, type NodeProps, Position } from "@xyflow/react";
import { describe, expect, it, vi } from "vitest";
import { ServiceNode, type ServiceNodeData } from "@/components/canvas/ServiceNode";
import { canvasEdge, FlowEdge, FlowEdgeDetails, type WireEdge } from "@/components/canvas/FlowEdge";
import { aiCanvasGraph, buildCanvasFlow, type CanvasFlow } from "./canvas-flow";
import { HEALTH_META, nodeAlerts } from "./canvas-flow-display";
import type { Service } from "./dokploy";
import { serializeServiceDescription } from "./service-notes";
import type { ServiceReferenceGraph } from "./service-references";

vi.mock("@/lib/client-actions", () => ({ appLifecycleAction: vi.fn(), composeLifecycleAction: vi.fn() }));
vi.mock("@xyflow/react", async (original) => ({
  ...await original<typeof import("@xyflow/react")>(),
  Handle: () => null,
}));

function service(id: string, patch: Partial<Service> = {}) {
  return {
    id, name: id, appName: id, kind: "application", status: "done", domains: [], ports: [],
    runtime: { health: "running", running: 1, total: 1 },
    env: "PRIVATE_KEY=never-show-this", deployments: [], ...patch,
  } as Service;
}

const intake = service("intake");
const worker = service("worker", {
  description: serializeServiceDescription({ notes: "Summaries\nOnly active orders", role: "ai" }),
});
const db = service("postgres", { status: "error", runtime: undefined });
const graph: ServiceReferenceGraph = {
  edges: [
    { source: intake.id, target: worker.id, kind: "reference", variables: ["LLM_HOST"] },
    { source: worker.id, target: db.id, kind: "reference", variables: ["PGUSER", "DATABASE_URL"] },
  ],
  warnings: {},
};

function renderNode(flow: CanvasFlow, id: string) {
  const node = flow.nodes.get(id)!;
  if ("card" in node) throw new Error("Expected a service node");
  return renderToStaticMarkup(createElement(ServiceNode, {
    data: { service: node.service, role: node.role, alerts: nodeAlerts(node), logo: null, onSelect: vi.fn() },
  } as NodeProps & { data: ServiceNodeData }));
}

function renderEdge(edge: WireEdge) {
  return renderToStaticMarkup(createElement("svg", null, createElement(FlowEdge, {
    ...edge, sourceX: 0, sourceY: 0, targetX: 150, targetY: 0,
    sourcePosition: Position.Right, targetPosition: Position.Left, markerEnd: "url(#arrow)",
  } as EdgeProps<WireEdge>)));
}

describe("typed service cards", () => {
  it("keeps role metadata out of notes and distinguishes a running service with a failed dependency", () => {
    const flow = buildCanvasFlow([intake, worker, db], graph);
    const html = renderNode(flow, worker.id);
    expect(html).toContain('title="Summaries\nOnly active orders"');
    expect(html).not.toContain("switchyard:canvas-role");
    expect(html).toContain(">AI</span>");
    expect(html).toContain(">Running</span>");
    expect(html).toContain(">Downstream</span>");
    expect(html).toContain("Downstream dependency postgres");
    expect(html).not.toContain(">Error</span>");
    expect(renderNode(flow, db.id)).toContain(">Error</span>");
    expect(renderNode(flow, intake.id)).not.toContain(">Downstream</span>");
  });

  it("shows real restart, upstream impact and unresolved reference labels without adding tab stops", () => {
    const flow = buildCanvasFlow([{ ...intake, pendingAction: "restart" }, worker], {
      ...graph, warnings: { worker: [{ serviceName: "db", variable: "PORT", reason: "missing" }] },
    });
    expect(renderNode(flow, intake.id)).toContain(">Restarting...</span>");
    const html = renderNode(flow, worker.id);
    expect(html).toContain(">Upstream</span>");
    expect(html).toContain("1 broken ref");
    expect(html).toContain("db.PORT");
    expect(html).not.toContain("<button");
    expect(html).not.toContain("tabindex=");
  });
});

describe("wire display", () => {
  it.each([
    ["online", "healthy"], ["degraded", "degraded"], ["offline", "error"], [undefined, "idle"],
  ] as const)("labels an explicit model wire using its %s probe", (status, health) => {
    const project = { projectId: "p", name: "Demo", environments: [{ environmentId: "e", name: "Test" }] };
    const app = { ...worker, projectId: "p", environmentId: "e" };
    const ai = aiCanvasGraph([{
      id: "mini", name: "Local mini", projectId: "p", environmentId: "e", providerType: "ollama",
      endpointUrl: "http://private-host:11434", defaultModel: "llama3", connectedServiceIds: [app.id], hasApiKey: true,
      lastProbe: status && {
        status, latencyMs: 42, reachable: status !== "offline", checkedAt: "2026-12-20T09:00:00Z", models: [],
      },
    }], [project], [app]);
    const flow = buildCanvasFlow([app], { edges: [], warnings: {} }, ai);
    const edge = canvasEdge(flow.wires[0], flow.nodes);
    const wire = renderEdge(edge);
    expect(wire).toContain(`AI · ${HEALTH_META[health].label}`);
    expect(wire).toContain(`stroke:${HEALTH_META[health].color}`);
    expect(wire).not.toContain('class="flow-highlight"');
    expect(edge.ariaLabel).toContain("worker is wired to Local mini (llama3)");
    expect(edge.ariaLabel).not.toContain("Inferred");
  });

  it("names the type, keys and reason on focus and selection, without exposing values", () => {
    const flow = buildCanvasFlow([intake, worker, db], graph);
    const edge = canvasEdge(flow.wires[1], flow.nodes);
    expect(edge.ariaLabel).toContain("Database, Error, worker references postgres, PGUSER, DATABASE_URL");
    expect(edge.ariaLabel).toContain("Last deployment failed");
    const wire = renderEdge(edge);
    expect(wire).toContain("Database · Error");
    expect(wire).not.toContain('class="flow-highlight"');
    for (const selected of [false, true]) {
      const detail = renderToStaticMarkup(createElement(FlowEdgeDetails, { edge: { ...edge, selected }, lifted: false }));
      expect(detail).toContain(selected ? 'role="region"' : 'role="tooltip"');
      expect(detail).toContain("PGUSER, DATABASE_URL");
      expect(detail).toContain("Last deployment failed");
      expect(detail).not.toContain("never-show-this");
    }
  });

  it("animates only confirmed references with running endpoints and preserves inferred styling", () => {
    const flow = buildCanvasFlow([intake, worker], graph);
    const healthy = flow.wires[0];
    expect(renderEdge(canvasEdge(healthy, flow.nodes))).toContain('class="flow-highlight"');
    const inferred = canvasEdge({ ...healthy, kind: "inferred", variables: [] }, flow.nodes);
    expect(inferred.ariaLabel).toContain("Inferred");
    expect(renderEdge(inferred)).toContain("stroke-dasharray:5 5");
    expect(renderEdge(inferred)).not.toContain("flow-highlight");
    for (const [patch, state] of [[{ runtime: undefined }, "Idle"], [{ pendingAction: "restart" }, "Degraded"]] as const) {
      const refreshed = buildCanvasFlow([intake, { ...worker, ...patch }], graph);
      const wire = renderEdge(canvasEdge(refreshed.wires[0], refreshed.nodes));
      expect(wire).toContain(`AI · ${state}`);
      expect(wire).not.toContain("flow-highlight");
    }
  });
});
