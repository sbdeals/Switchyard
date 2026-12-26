"use client";

import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { BrainCircuit, Copy, LayoutGrid, Undo2 } from "lucide-react";
import {
  ReactFlow,
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  Panel,
  type Node,
  useNodesState,
  useEdgesState,
  type NodeChange,
  type ReactFlowInstance,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { ServiceReferenceGraph } from "@/lib/service-references";
import type { ProjectNode, Service } from "@/lib/dokploy";
import { aiCanvasId, buildCanvasFlow, type AiCanvasGraph, type FlowTab } from "@/lib/canvas-flow";
import { nodeAlerts } from "@/lib/canvas-flow-display";
import { NODE_ROLES } from "@/lib/canvas-node-roles";
import { applySelectionChanges, hasSelectionModifier } from "@/lib/bulk-selection";
import { canvasEdge, FlowEdge, FlowEdgeDetails, type WireEdge } from "@/components/canvas/FlowEdge";
import { FlowHealthPanel, type FlowHealthHandle } from "@/components/canvas/FlowHealthPanel";
import { useDensity } from "@/components/platform/Density";
import type { AiNode } from "@/lib/ai-node";
import { resolveServiceDisplay, serviceAccent, serviceSubtitle } from "@/lib/service-meta";
import { serviceFilterOpacity } from "@/lib/service-filter";
import { resolveServiceLogo, useTemplateLogos } from "@/lib/service-logo";
import { ServiceNode, type ServiceNodeData } from "@/components/canvas/ServiceNode";
import { AI_ACCENT, AI_HEIGHT, AiModelNode, aiFlowNode, type AiModelNodeData } from "@/components/canvas/AiModelNode";
import { SHORTCUTS } from "@/lib/shortcuts";
import { reducedMotionQuery, reveal } from "@/lib/motion";
import { useDialogFocus } from "@/components/use-focus-trap";
import { pruneCanvasPositions } from "@/lib/canvas-positions";
import { useTheme } from "@/components/ThemeProvider";
import { CanvasResizeFit } from "@/components/canvas/CanvasResizeFit";
import { canvasAutoLayout, canvasGroupedLayout } from "@/lib/canvas-auto-layout";
import {
  createCanvasLayoutActions,
  loadPositions,
  offerCanvasPlacement,
  positionsForCanvasSync,
  savePositions,
} from "@/lib/canvas-layout-actions";
import { QuickDeployMenu } from "@/components/QuickDeployMenu";
import {
  canvasCenter,
  isCanvasCreateShortcut,
  mergeNodePositions,
  placeService,
  screenToFlowPosition,
  type Point,
  type Positions,
} from "@/lib/canvas-layout";

const nodeTypes = { service: ServiceNode, ai: AiModelNode };
const emptyAiGraph: AiCanvasGraph = { cards: [], edges: [] };
const edgeTypes = { flow: FlowEdge };

export type CanvasCommand = {
  id: "flowprint" | "tidy" | "canvas-create" | "fit" | "undo";
  nonce: number;
};

function fitCanvas(flow: ReactFlowInstance<Node, WireEdge> | null) {
  void flow?.fitView({
    padding: 0.3,
    maxZoom: 1,
    duration: window.matchMedia?.(reducedMotionQuery).matches ? 0 : reveal.duration * 1000,
  });
}

export function FlowCanvas({
  services,
  allServices = services,
  graph,
  matchingIds,
  onSelect,
  onDuplicate,
  selectedIds,
  onSelectionChange,
  selectionDisabled = false,
  projects,
  onDeployed,
  aiGraph = emptyAiGraph,
  allAiNodes = [],
  onBlueprint,
  onAddAi,
  onSelectAi,
  onMoveAi,
  command,
  onCommandHandled,
  onUndoAvailable,
}: {
  services: Service[];
  allServices?: Service[];
  graph: ServiceReferenceGraph;
  matchingIds: ReadonlySet<string>;
  onSelect: (service: Service, tab?: FlowTab) => void;
  selectedIds: string[];
  onSelectionChange: (ids: string[]) => void;
  selectionDisabled?: boolean;
  onDuplicate: (service: Service) => void;
  projects: ProjectNode[];
  onDeployed: (id: string) => void;
  aiGraph?: AiCanvasGraph;
  allAiNodes?: AiNode[];
  onBlueprint?: (environmentId?: string) => void;
  onAddAi?: (position: Point, environmentId: string) => void;
  onSelectAi?: (id: string) => void;
  onMoveAi?: (node: AiNode, position: Point) => void;
  command?: CanvasCommand;
  onCommandHandled?: (nonce: number) => void;
  onUndoAvailable?: (canUndo: boolean) => void;
}) {
  const { theme } = useTheme();
  const { mode } = useDensity();
  const [menu, setMenu] = useState<{ service: Service; x: number; y: number } | null>(null);
  const menuRef = useDialogFocus<HTMLDivElement>(() => setMenu(null));
  const canvasRef = useRef<HTMLDivElement>(null);
  const flowRef = useRef<ReactFlowInstance<Node, WireEdge> | null>(null);
  const healthRef = useRef<FlowHealthHandle>(null);
  const [ready, setReady] = useState(false);
  const [creation, setCreation] = useState<{ screen: Point; flow: Point } | null>(null);
  // Keep a just-created position through refreshes, even if storage is disabled.
  const [createdPositions, setCreatedPositions] = useState<Positions>({});

  function openAt(screen: Point) {
    if (selectionDisabled) return;
    const bounds = canvasRef.current?.querySelector(".react-flow")?.getBoundingClientRect();
    const flow = flowRef.current;
    if (!bounds || !flow) return;
    canvasRef.current?.focus();
    setCreation({ screen, flow: screenToFlowPosition(screen, bounds, flow.getViewport()) });
  }

  // Catalog logos for Railway-style node icons (null while the catalog loads).
  const logos = useTemplateLogos();
  const [hoveredEdge, setHoveredEdge] = useState<string | null>(null);
  const flow = useMemo(() => buildCanvasFlow(services, graph, aiGraph), [services, graph, aiGraph]);
  const connections = useMemo(() => flow.wires.map((wire) => canvasEdge(wire, flow.nodes)), [flow]);

  const selectedIdsRef = useRef(selectedIds);
  const models = useMemo(() => new Map(aiGraph.cards.map((card) => [card.id, card.model])), [aiGraph.cards]);

  useEffect(() => {
    selectedIdsRef.current = selectedIds;
  }, [selectedIds]);

  // Default view: one block per project / environment, sorted so it is stable
  // across reloads (Map order follows the fetch, which can vary). The group name
  // renders inside each card (nodes are draggable — a label pinned to the
  // background would stay behind when its services move).
  const { ordered, automatic } = useMemo(() => {
    const cards = Array.from(flow.nodes.values(), (node) => {
      if ("card" in node) return { ...node.card, height: AI_HEIGHT };
      const { service, role } = node;
      const alerts = nodeAlerts(node);
      // Reserve room for alert rows and deploy controls before the first measurement.
      const pending = service.pendingChanges?.count || service.pendingChanges?.unavailable;
      const height = 108 + 25 * Math.ceil(alerts.length / 2) + (pending ? 112 : 0);
      return { id: service.id, name: service.name, kind: service.kind, height, service, role, alerts };
    });
    const groups = new Map<string, typeof cards>();
    for (const card of cards) {
      const item = card.kind === "ai" ? card : card.service;
      const key = `${item.projectName} / ${item.environmentName}`;
      (groups.get(key) ?? groups.set(key, []).get(key)!).push(card);
    }
    const blocks = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, svcs]) => svcs);
    return { ordered: blocks.flat(), automatic: canvasGroupedLayout(blocks, flow.wires) };
  }, [flow]);

  const buildNodes = useCallback(
    (overrides: Positions, current: Node[] = []): Node[] => {
      const saved = { ...loadPositions(), ...createdPositions, ...overrides };
      const nodes = ordered.map((card): Node => {
        if (card.kind === "ai") {
          if (card.model.position) saved[card.id] ??= card.model.position;
          return aiFlowNode(card, automatic[card.id], !!onMoveAi);
        }
        const { service, role, alerts, height } = card;
        const status = resolveServiceDisplay(service.status, service.runtime, service);
        const alertLabel = alerts.map((alert) => `, ${alert.ariaLabel}`).join("");
        const pendingChanges = service.pendingChanges?.count ?? 0;
        const pendingLabel = service.pendingChanges?.unavailable ? ", pending changes unavailable"
          : pendingChanges > 0 ? `, ${pendingChanges} ${pendingChanges === 1 ? "change" : "changes"} not deployed` : "";
        return {
          id: service.id,
          type: "service",
          // Pending nodes contain independent deploy controls; their wrapper
          // must not turn those controls into descendants of a button.
          ariaRole: pendingChanges > 0 ? "group" : "button",
          ariaLabel: `${service.name}, ${serviceSubtitle(service)}, ${status.label}${status.detail ? ` (${status.detail})` : ""}${alertLabel}${pendingLabel}${selectedIds.includes(service.id) ? ", selected" : ""} — open details`,
          domAttributes: { "aria-roledescription": `${NODE_ROLES[role].label} service node` },
          initialHeight: height,
          className: "rounded-xl focus-visible:!outline-2 focus-visible:!outline-offset-2 focus-visible:!outline-[var(--color-brand)]",
          selected: selectedIds.includes(service.id),
          position: automatic[service.id],
          data: {
            service,
            logo: resolveServiceLogo(service, logos),
            role,
            alerts,
            onSelect,
          } satisfies ServiceNodeData,
        };
      });
      return mergeNodePositions(nodes, saved, current);
    },
    [ordered, automatic, onSelect, onMoveAi, logos, selectedIds, createdPositions]
  );

  // Restore the browser's layout after hydration. An AI node's position on the
  // server is the default until this browser saves a drag or uses Tidy up.
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState(connections);
  const layoutActions = useRef<ReturnType<typeof createCanvasLayoutActions> | null>(null);
  const positionsLoaded = useRef(false);
  const [canUndo, setCanUndo] = useState(false);
  const [animating, setAnimating] = useState(false);
  const reportUndo = useEffectEvent((available: boolean) => onUndoAvailable?.(available));

  useEffect(() => {
    const getPositions = () => Object.fromEntries(
      (flowRef.current?.getNodes() ?? []).map((node) => [node.id, node.position])
    );
    const setPositions = (positions: Positions) => setNodes((current) => current.map((node) => (
      positions[node.id] ? { ...node, position: positions[node.id] } : node
    )));
    const actions = createCanvasLayoutActions({
      getPositions,
      setPositions,
      onUndoAvailable: (available) => {
        setCanUndo(available);
        reportUndo(available);
      },
      onAnimating: setAnimating,
      onSettled: () => fitCanvas(flowRef.current),
    });
    layoutActions.current = actions;
    const stopPlacement = offerCanvasPlacement({
      getPositions,
      place(positions) {
        setCreatedPositions((current) => ({ ...current, ...positions }));
        setPositions(positions);
      },
    });
    return () => {
      stopPlacement();
      actions.dispose();
      reportUndo(false);
    };
  }, [setNodes]);

  const tidyUp = () => {
    const current = flowRef.current?.getNodes();
    if (!current?.length) return;
    const positions = canvasAutoLayout(current.map((node) => {
      const item = node.type === "ai" ? (node.data as AiModelNodeData).model : (node.data as ServiceNodeData).service;
      return {
        id: node.id,
        name: item.name,
        kind: "kind" in item ? item.kind : "ai",
        width: node.measured?.width,
        height: node.measured?.height,
      };
    }), connections);
    layoutActions.current?.tidy(positions);
  };

  // Switching from another view mounts React Flow asynchronously. Wait for its
  // viewport and use the latest scope without replaying the command on a poll.
  const handled = useRef<number | undefined>(undefined);
  const runCommand = useEffectEvent((nonce: number) => {
    if (!command || command.nonce !== nonce || handled.current === nonce) return;
    handled.current = nonce;
    onCommandHandled?.(nonce);
    if (selectionDisabled) return;
    switch (command.id) {
      case "flowprint":
        healthRef.current?.open();
        break;
      case "canvas-create": {
        const bounds = canvasRef.current?.querySelector(".react-flow")?.getBoundingClientRect();
        if (bounds) openAt(canvasCenter(bounds));
        break;
      }
      case "tidy":
        if (!animating) tidyUp();
        break;
      case "fit":
        fitCanvas(flowRef.current);
        break;
      case "undo":
        layoutActions.current?.undo();
        break;
    }
  });
  const nonce = command?.nonce;
  useEffect(() => {
    if (!ready || nonce === undefined) return;
    const frame = requestAnimationFrame(() => runCommand(nonce));
    return () => cancelAnimationFrame(frame);
  }, [ready, nonce]);

  // A selection rectangle can include wires. Avoid covering a bulk selection
  // with a detail card for an incidental edge.
  const detailEdge = edges.find((edge) => edge.id === hoveredEdge)
    ?? (selectedIds.length === 0 ? edges.find((edge) => edge.selected) : undefined);
  const detailModel = detailEdge?.selected && models.get(detailEdge.target);
  const consumer = detailEdge && detailModel && flow.nodes.get(detailEdge.source);

  // Re-sync with fresh server data (added/removed services, status changes)
  // while keeping in-session positions, including Tidy/Undo and active drags.
  useEffect(() => {
    // Restore browser storage after hydration. Reading it during the first
    // render disagrees with the server's default positions.
    const preserveCurrent = positionsLoaded.current;
    positionsLoaded.current = true;
    setNodes((curr) => {
      return buildNodes(positionsForCanvasSync(curr, preserveCurrent), preserveCurrent ? curr : []);
    });
  }, [buildNodes, setNodes]);

  // Keep the selected connection's detail open across live status updates.
  useEffect(() => {
    setEdges((current) => {
      const selected = new Set(current.filter((edge) => edge.selected).map((edge) => edge.id));
      return connections.map((edge) => selected.has(edge.id) ? { ...edge, selected: true } : edge);
    });
  }, [connections, setEdges]);

  const handleNodesChange = useCallback(
    (changes: NodeChange[]) => {
      const allowed = changes.filter((change) =>
        change.type !== "select" || (!selectionDisabled && !models.has(change.id))
      );
      onNodesChange(allowed);
      const selectionChanges = allowed.filter((change) => change.type === "select");
      if (selectionChanges.length > 0) {
        selectedIdsRef.current = applySelectionChanges(selectedIdsRef.current, selectionChanges);
        onSelectionChange(selectedIdsRef.current);
      }
      // Persist positions after a drag — but only the nodes the user actually
      // dragged. Saving every node's position (the old behavior) froze the
      // auto-layout into localStorage, so default-layout improvements never
      // applied to returning users. Stale entries for deleted services are
      // pruned against the full workspace, including filtered-out projects.
      const draggedIds = changes
        .filter((c) => c.type === "position" && !c.dragging)
        .map((c) => (c as { id: string }).id);
      if (draggedIds.length > 0) {
        setNodes((curr) => {
          const pos = loadPositions();
          for (const id of draggedIds) {
            const n = curr.find((n) => n.id === id);
            if (n) pos[id] = n.position;
          }
          savePositions(pruneCanvasPositions(pos, [
            ...allServices.map((service) => service.id), ...allAiNodes.map(aiCanvasId),
          ]));
          return curr;
        });
      }
    },
    [onNodesChange, setNodes, allServices, allAiNodes, models, onSelectionChange, selectionDisabled]
  );

  return (
    <div
      ref={canvasRef}
      role="region"
      aria-label="Service canvas"
      title="Double-click or right-click empty canvas to create a service. Press N to create at the center."
      aria-keyshortcuts="N"
      tabIndex={0}
      onKeyDown={(event) => {
        if (!isCanvasCreateShortcut(event, event.target === event.currentTarget)) return;
        const bounds = canvasRef.current?.querySelector(".react-flow")?.getBoundingClientRect();
        if (!bounds) return;
        event.preventDefault();
        openAt(canvasCenter(bounds));
      }}
      className="relative h-[calc(100dvh-20rem)] min-h-80 w-full overflow-hidden rounded-2xl border border-[var(--color-border)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand)] sm:h-[calc(100dvh-16rem)] lg:h-[calc(100vh-13rem)] max-lg:[&_button]:min-h-10 max-lg:[&_button]:min-w-10"
    >
      <ReactFlow<Node, WireEdge>
        onInit={(flow) => { flowRef.current = flow; setReady(true); }}
        onPaneClick={() => canvasRef.current?.focus()}
        onDoubleClick={(event) => {
          if (!(event.target instanceof Element) || !event.target.classList.contains("react-flow__pane")) return;
          event.preventDefault();
          openAt({ x: event.clientX, y: event.clientY });
        }}
        onPaneContextMenu={(event) => {
          if (!(event.target instanceof Element) || !event.target.classList.contains("react-flow__pane")) return;
          event.preventDefault();
          openAt({ x: event.clientX, y: event.clientY });
        }}
        zoomOnDoubleClick={false}
        nodes={nodes.map((node) => ({
          ...node,
          style: { ...node.style, opacity: serviceFilterOpacity(node.type === "ai" || matchingIds.has(node.id)) },
        }))}
        edges={edges.map((edge) => ({
          ...edge,
          style: {
            ...edge.style,
            opacity: serviceFilterOpacity(matchingIds.has(edge.source), models.has(edge.target) || matchingIds.has(edge.target)),
          },
        }))}
        onNodesChange={handleNodesChange}
        onNodeDragStop={(_, _node, draggedNodes) => {
          for (const node of draggedNodes) {
            const model = models.get(node.id);
            if (model) onMoveAi?.(model, node.position);
          }
          // A later drag supersedes a quick-deploy placement, including when
          // localStorage is unavailable and only the in-memory placement exists.
          setCreatedPositions((positions) => draggedNodes.reduce((updated, node) =>
            Object.hasOwn(updated, node.id)
              ? placeService(updated, node.id, node.position)
              : updated, positions));
        }}
        onEdgesChange={onEdgesChange}
        onNodeClick={(e, node) => {
          // Shift/Ctrl/⌘-click toggles bulk selection instead of opening details.
          if (selectionDisabled || hasSelectionModifier(e)) return;
          if (node.type === "ai") onSelectAi?.((node.data as AiModelNodeData).model.id);
          else onSelect((node.data as ServiceNodeData).service);
        }}
        onKeyDown={(e) => {
          if (!SHORTCUTS.openService.keys.some((key) => key === e.key)) return;
          if (selectionDisabled || hasSelectionModifier(e)) return;
          const target = e.target as HTMLElement;
          if (!target.classList.contains("react-flow__node")) return;
          const model = models.get(target.dataset.id ?? "");
          if (model) {
            e.preventDefault();
            onSelectAi?.(model.id);
            return;
          }
          const service = services.find((s) => s.id === target.dataset.id);
          if (!service) return;
          e.preventDefault();
          onSelect(service);
        }}
        ariaLabelConfig={{
          "node.a11yDescription.keyboardDisabled": "Press Enter or Space to open service details. Use arrow keys to move a selected service; Escape clears selection.",
          "edge.a11yDescription.default": "Press Enter or Space to inspect the connection. Escape clears selection.",
        }}
        onEdgeMouseEnter={(_, edge) => setHoveredEdge(edge.id)}
        onEdgeMouseLeave={() => setHoveredEdge(null)}
        onNodeContextMenu={(event, node) => {
          event.preventDefault();
          if (selectionDisabled) return;
          if (node.type === "ai") {
            onSelectAi?.((node.data as AiModelNodeData).model.id);
            return;
          }
          setMenu({
            service: (node.data as ServiceNodeData).service,
            x: Math.min(event.clientX, window.innerWidth - 200),
            y: Math.min(event.clientY, window.innerHeight - 52),
          });
        }}
        onMoveStart={() => {
          setHoveredEdge(null);
          setMenu(null);
        }}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        elementsSelectable={!selectionDisabled}
        multiSelectionKeyCode={["Shift", "Control", "Meta"]}
        selectionKeyCode={selectionDisabled ? null : "Shift"}
        deleteKeyCode={null}
        nodesConnectable={false}
        nodesDraggable={!animating}
        colorMode={theme}
        fitView
        fitViewOptions={{ padding: 0.3, maxZoom: 1 }}
        proOptions={{ hideAttribution: true }}
        minZoom={0.3}
        maxZoom={1.5}
      >
        <CanvasResizeFit />
        <Background variant={BackgroundVariant.Dots} gap={22} size={1.5} color="var(--color-canvas-dots)" bgColor="var(--color-bg)" />
        {/* On a phone, the zoom buttons are in this corner. */}
        {mode === "pro" && <Panel position="top-left" className="sy-enter pointer-events-none flex max-w-[calc(100%-19rem)] flex-col items-start gap-2 max-sm:!hidden">
          <p className="rounded-lg bg-[var(--color-surface)] px-2 py-1 text-xs text-[var(--color-fg-muted)] max-md:hidden">
            Shift-drag or Shift/Ctrl/⌘-click to select services
          </p>
          {edges.length > 0 && (
            <div aria-label="Connection legend" className="flex flex-wrap gap-x-3 gap-y-1 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-[11px] text-[var(--color-fg-muted)]">
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden="true" className="w-5 border-t-2 border-[var(--color-fg)]" />
                Reference
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden="true" className="w-5 border-t-2 border-dashed border-[var(--color-fg-subtle)]" />
                Inferred
              </span>
              {aiGraph.edges.length > 0 && (
                <span className="inline-flex items-center gap-1.5">
                  <BrainCircuit aria-hidden="true" className="size-3.5 text-[var(--color-info)]" />
                  AI model probe
                </span>
              )}
            </div>
          )}
        </Panel>}
        <div role="group" aria-label="Canvas controls">
          <Controls aria-label="" className="!border-[var(--color-border-strong)] !bg-[var(--color-surface)] max-sm:!bottom-auto max-sm:!top-0 max-lg:[&_button]:!h-10 max-lg:[&_button]:!w-10" />
        </div>
        <Panel position="top-right">
          <button
            type="button"
            onClick={tidyUp}
            disabled={selectionDisabled || animating || nodes.length === 0}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface)] px-3 py-2 text-xs font-medium text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-fg)] disabled:opacity-50"
          >
            <LayoutGrid className="size-3.5" /> Tidy up
          </button>
        </Panel>
        {canUndo && (
          <Panel position="bottom-center">
            <div
              role="status"
              className="flex items-center gap-3 rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] px-3 py-2 text-xs shadow-lg"
            >
              <span>Canvas tidied up</span>
              <button
                type="button"
                onClick={() => layoutActions.current?.undo()}
                className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 font-medium text-[var(--color-brand)] hover:bg-[var(--color-surface-hover)]"
              >
                <Undo2 className="size-3.5" /> Undo
              </button>
            </div>
          </Panel>
        )}
        {mode === "pro" && <MiniMap
          pannable
          zoomable
          nodeColor={(n) =>
            n.type === "service"
              ? serviceAccent((n.data as ServiceNodeData).service)
              : AI_ACCENT
          }
          maskColor="var(--color-canvas-mask)"
          className="!bg-[var(--color-bg-elevated)] max-sm:hidden"
        />}
      </ReactFlow>
      {detailEdge && (
        <FlowEdgeDetails edge={detailEdge} lifted={canUndo} disabled={selectionDisabled}
          onOpenAi={detailModel && onSelectAi ? () => onSelectAi(detailModel.id) : undefined}
          onOpenVariables={consumer && "service" in consumer ? () => onSelect(consumer.service, "variables") : undefined}
        />
      )}
      <FlowHealthPanel ref={healthRef} flow={flow} onJump={onSelect} onSelectAi={onSelectAi} disabled={selectionDisabled} />
      {menu && (
        <>
          <div className="fixed inset-0 z-30" onClick={() => setMenu(null)} onContextMenu={(event) => {
            event.preventDefault();
            setMenu(null);
          }} />
          <div
            ref={menuRef}
            role="menu"
            aria-label={`${menu.service.name} actions`}
            style={{ left: menu.x, top: menu.y }}
            className="fixed z-40 w-48 rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] p-1 shadow-xl"
          >
            <button
              type="button"
              role="menuitem"
              data-autofocus
              onClick={() => {
                onDuplicate(menu.service);
                setMenu(null);
              }}
              className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-xs text-[var(--color-fg-muted)] hover:bg-[var(--color-surface)] hover:text-[var(--color-fg)]"
            >
              <Copy className="size-3.5" /> Duplicate service
            </button>
          </div>
        </>
      )}
      {creation && (
        <QuickDeployMenu
          projects={projects}
          simple={mode === "simple"}
          anchor={creation.screen}
          onBlueprint={onBlueprint}
          onAddAi={onAddAi ? (environmentId) => onAddAi(creation.flow, environmentId) : undefined}
          onClose={() => setCreation((current) => current === creation ? null : current)}
          onDeployed={(id) => {
            setCreatedPositions((positions) => placeService(positions, id, creation.flow));
            savePositions(placeService(loadPositions(), id, creation.flow));
            setNodes((curr) => curr.map((node) => node.id === id ? { ...node, position: creation.flow } : node));
            setCreation((current) => current === creation ? null : current);
            onDeployed(id);
          }}
        />
      )}
    </div>
  );
}
