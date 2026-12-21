"use client";

import { Copy } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { LayoutGrid, Undo2 } from "lucide-react";
import {
  ReactFlow,
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  MarkerType,
  Panel,
  type Node,
  type Edge,
  useNodesState,
  useEdgesState,
  type NodeChange,
  type ReactFlowInstance,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { ServiceReferenceGraph } from "@/lib/service-references";
import type { ProjectNode, Service } from "@/lib/dokploy";
import { applySelectionChanges } from "@/lib/bulk-selection";
import { resolveServiceDisplay, serviceAccent, serviceSubtitle } from "@/lib/service-meta";
import { serviceFilterOpacity } from "@/lib/service-filter";
import { resolveServiceLogo, useTemplateLogos } from "@/lib/service-logo";
import { ServiceNode, type ServiceNodeData } from "@/components/canvas/ServiceNode";
import { SHORTCUTS } from "@/lib/shortcuts";
import { useDialogFocus } from "@/components/use-focus-trap";
import { pruneCanvasPositions } from "@/lib/canvas-positions";
import { useTheme } from "@/components/ThemeProvider";
import { hasSelectionModifier } from "@/lib/bulk-selection";
import { CanvasResizeFit } from "@/components/canvas/CanvasResizeFit";
import { canvasAutoLayout } from "@/lib/canvas-auto-layout";
import {
  createCanvasLayoutActions,
  loadPositions,
  positionsForCanvasSync,
  savePositions,
} from "@/lib/canvas-layout-actions";
import { QuickDeployMenu } from "@/components/QuickDeployMenu";
import {
  CANVAS_ROW_HEIGHT as ROW_H,
  canvasCenter,
  isCanvasCreateShortcut,
  mergeNodePositions,
  placeService,
  screenToFlowPosition,
  type Point,
  type Positions,
} from "@/lib/canvas-layout";

const COL_W = 300;
/**
 * Group-columns per grid row. With one column per project, an unbounded row
 * turns a dozen projects into a horizontal strip; wrapping at 4 keeps the
 * default view roughly viewport-shaped without letting tall groups (many
 * services) dominate the fold.
 */
const GRID_COLS = 4;
/** Vertical padding between grid rows — room for the next row's group label. */
const ROW_GAP = 72;

const nodeTypes = { service: ServiceNode };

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
}: {
  services: Service[];
  allServices?: Service[];
  graph: ServiceReferenceGraph;
  matchingIds: ReadonlySet<string>;
  onSelect: (service: Service) => void;
  selectedIds: string[];
  onSelectionChange: (ids: string[]) => void;
  selectionDisabled?: boolean;
  onDuplicate: (service: Service) => void;
  projects: ProjectNode[];
  onDeployed: (id: string) => void;
}) {
  const { theme } = useTheme();
  const [menu, setMenu] = useState<{ service: Service; x: number; y: number } | null>(null);
  const menuRef = useDialogFocus<HTMLDivElement>(() => setMenu(null));
  const canvasRef = useRef<HTMLDivElement>(null);
  const flowRef = useRef<ReactFlowInstance | null>(null);
  const [creation, setCreation] = useState<{ screen: Point; flow: Point } | null>(null);
  // Keep a just-created position through refreshes, even if storage is disabled.
  const [createdPositions, setCreatedPositions] = useState<Positions>({});

  function openAt(screen: Point) {
    const bounds = canvasRef.current?.querySelector(".react-flow")?.getBoundingClientRect();
    const flow = flowRef.current;
    if (!bounds || !flow) return;
    canvasRef.current?.focus();
    setCreation({ screen, flow: screenToFlowPosition(screen, bounds, flow.getViewport()) });
  }

  // Catalog logos for Railway-style node icons (null while the catalog loads).
  const logos = useTemplateLogos();
  const [hoveredEdge, setHoveredEdge] = useState<{ id: string; x: number; y: number } | null>(null);
  const selectedIdsRef = useRef(selectedIds);

  useEffect(() => {
    selectedIdsRef.current = selectedIds;
  }, [selectedIds]);

  const buildNodes = useCallback(
    (overrides: Positions, current: Node[] = []): Node[] => {
      const saved = { ...loadPositions(), ...createdPositions, ...overrides };
      // Group by project / environment for a tidy default layout. The group
      // name renders inside each card (nodes are draggable — a label pinned to
      // the background would stay behind when its services move).
      const groups = new Map<string, Service[]>();
      for (const svc of services) {
        const key = `${svc.projectName} / ${svc.environmentName}`;
        (groups.get(key) ?? groups.set(key, []).get(key)!).push(svc);
      }
      const nodes: Node[] = [];
      // Grid default layout: groups wrap after GRID_COLS columns instead of
      // stretching into one endless horizontal row. Each grid row starts below
      // the tallest group of the previous row. Sorted so the grid is stable
      // across reloads (Map order follows the fetch, which can vary).
      const ordered = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
      let col = 0;
      let rowY = 0;
      let rowMaxServices = 0;
      for (const [, svcs] of ordered) {
        if (col === GRID_COLS) {
          rowY += rowMaxServices * ROW_H + ROW_GAP;
          col = 0;
          rowMaxServices = 0;
        }
        const x = col * COL_W;
        svcs.forEach((service, row) => {
          const status = resolveServiceDisplay(service.status, service.runtime, service);
          const pendingChanges = service.pendingChanges?.count ?? 0;
          nodes.push({
            id: service.id,
            type: "service",
            // Pending nodes contain independent deploy controls; their wrapper
            // must not turn those controls into descendants of a button.
            ariaRole: pendingChanges > 0 ? "group" : "button",
            ariaLabel: `${service.name}, ${serviceSubtitle(service)}, ${status.label}${status.detail ? ` (${status.detail})` : ""}${(graph.warnings[service.id]?.length ?? 0) > 0 ? `, ${graph.warnings[service.id].length} broken ref${graph.warnings[service.id].length === 1 ? "" : "s"}` : ""}${pendingChanges > 0 ? `, ${pendingChanges} ${pendingChanges === 1 ? "change" : "changes"} not deployed` : ""}${selectedIds.includes(service.id) ? ", selected" : ""} — open details`,
            initialHeight: pendingChanges > 0 ? 192 : undefined,
            className: "rounded-xl focus-visible:!outline-2 focus-visible:!outline-offset-2 focus-visible:!outline-[var(--color-brand)]",
            selected: selectedIds.includes(service.id),
            position: { x, y: rowY + row * ROW_H },
            data: {
              service,
              logo: resolveServiceLogo(service, logos),
              referenceWarnings: graph.warnings[service.id] ?? [],
              onSelect,
            } as ServiceNodeData,
          });
        });
        rowMaxServices = Math.max(rowMaxServices, svcs.length);
        col++;
      }
      return mergeNodePositions(nodes, saved, current);
    },
    [services, onSelect, logos, graph.warnings, selectedIds, createdPositions]
  );

  const buildEdges = useCallback(
    (): Edge[] =>
      graph.edges.map((e) => {
        const source = services.find((s) => s.id === e.source);
        const target = services.find((s) => s.id === e.target);
        const inferred = e.kind === "inferred";
        const accent = inferred ? "var(--color-fg-subtle)" : target ? serviceAccent(target) : "var(--color-brand)";
        const description = e.kind === "reference"
          ? `${source?.name} references ${target?.name}: ${e.variables.map((v) => `${target?.name}.${v}`).join(", ")}`
          : `inferred: ${source?.name} mentions ${target?.name} in its env (heuristic)`;
        return {
          id: `${e.source}->${e.target}`,
          source: e.source,
          target: e.target,
          ariaLabel: description,
          label: e.kind === "reference" ? e.variables.join(", ") : undefined,
          labelStyle: { fill: "var(--color-fg)", fontSize: 11 },
          labelBgStyle: { fill: "var(--color-surface)", stroke: "var(--color-border-strong)" },
          labelBgPadding: [6, 4] as [number, number],
          labelBgBorderRadius: 4,
          markerEnd: { type: MarkerType.ArrowClosed, color: accent, width: 18, height: 18 },
          deletable: false,
          style: { stroke: accent, strokeWidth: 1.5, strokeDasharray: inferred ? "5 5" : undefined },
        };
      }),
    [graph.edges, services]
  );

  // Saved positions are browser-only. Build nodes in the effect below so server
  // grid positions cannot hydrate over the user's persisted layout.
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState(buildEdges());
  const layoutActions = useRef<ReturnType<typeof createCanvasLayoutActions> | null>(null);
  const positionsLoaded = useRef(false);
  const [canUndo, setCanUndo] = useState(false);
  const [animating, setAnimating] = useState(false);

  useEffect(() => {
    const actions = createCanvasLayoutActions({
      getPositions: () => Object.fromEntries(
        (flowRef.current?.getNodes() ?? []).map((node) => [node.id, node.position])
      ),
      setPositions: (positions) => setNodes((current) => current.map((node) => (
        positions[node.id] ? { ...node, position: positions[node.id] } : node
      ))),
      onUndoAvailable: setCanUndo,
      onAnimating: setAnimating,
      onSettled: () => {
        void flowRef.current?.fitView({
          padding: 0.3,
          maxZoom: 1,
          duration: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 200,
        });
      },
    });
    layoutActions.current = actions;
    return () => actions.dispose();
  }, [setNodes]);

  const tidyUp = () => {
    const current = flowRef.current?.getNodes();
    if (!current?.length) return;
    const positions = canvasAutoLayout(current.map((node) => {
      const { service } = node.data as ServiceNodeData;
      return {
        id: node.id,
        name: service.name,
        kind: service.kind,
        width: node.measured?.width,
        height: node.measured?.height,
      };
    }), graph.edges);
    layoutActions.current?.tidy(positions);
  };
  const hoveredDescription = edges.find((e) => e.id === hoveredEdge?.id)?.ariaLabel;

  // Re-sync with fresh server data (added/removed services, status changes)
  // while keeping in-session positions, including Tidy/Undo and active drags.
  useEffect(() => {
    // Restore browser storage after hydration. Reading it during the first
    // render disagrees with the server's default positions.
    const preserveCurrent = positionsLoaded.current;
    positionsLoaded.current = true;
    setNodes((curr) => {
      const current = curr.filter((node) => node.type === "service");
      return buildNodes(positionsForCanvasSync(current, preserveCurrent), preserveCurrent ? current : []);
    });
    setEdges(buildEdges());
  }, [buildNodes, buildEdges, setNodes, setEdges]);

  const handleNodesChange = useCallback(
    (changes: NodeChange[]) => {
      const allowed = selectionDisabled
        ? changes.filter((change) => change.type !== "select")
        : changes;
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
            const n = curr.find((n) => n.id === id && n.type === "service");
            if (n) pos[id] = n.position;
          }
          savePositions(pruneCanvasPositions(pos, allServices.map((service) => service.id)));
          return curr;
        });
      }
    },
    [onNodesChange, setNodes, allServices, onSelectionChange, selectionDisabled]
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
      <p className="pointer-events-none absolute left-3 top-3 z-10 rounded-lg bg-[var(--color-surface)] px-2 py-1 text-xs text-[var(--color-fg-muted)]">
        Shift-drag or Shift/Ctrl/⌘-click to select services
      </p>
      <ReactFlow<Node, Edge>
        onInit={(flow) => { flowRef.current = flow; }}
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
          style: { ...node.style, opacity: serviceFilterOpacity(matchingIds.has(node.id)) },
        }))}
        edges={edges.map((edge) => ({
          ...edge,
          style: {
            ...edge.style,
            opacity: serviceFilterOpacity(matchingIds.has(edge.source), matchingIds.has(edge.target)),
          },
        }))}
        onNodesChange={handleNodesChange}
        onNodeDragStop={(_, _node, draggedNodes) => {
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
          if (!hasSelectionModifier(e)) onSelect((node.data as ServiceNodeData).service);
        }}
        onKeyDown={(e) => {
          if (!SHORTCUTS.openService.keys.some((key) => key === e.key)) return;
          if (hasSelectionModifier(e)) return;
          const target = e.target as HTMLElement;
          if (!target.classList.contains("react-flow__node")) return;
          const service = services.find((s) => s.id === target.dataset.id);
          if (!service) return;
          e.preventDefault();
          onSelect(service);
        }}
        ariaLabelConfig={{
          "node.a11yDescription.keyboardDisabled": "Press Enter or Space to open service details. Use arrow keys to move a selected service; Escape clears selection.",
        }}
        onEdgeMouseEnter={(event, edge) => setHoveredEdge({ id: edge.id, x: event.clientX, y: event.clientY })}
        onEdgeMouseMove={(event, edge) => setHoveredEdge({ id: edge.id, x: event.clientX, y: event.clientY })}
        onEdgeMouseLeave={() => setHoveredEdge(null)}
        onNodeContextMenu={(event, node) => {
          event.preventDefault();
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
        elementsSelectable={!selectionDisabled}
        multiSelectionKeyCode={["Shift", "Control", "Meta"]}
        selectionKeyCode={selectionDisabled ? null : "Shift"}
        deleteKeyCode={null}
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
        {edges.length > 0 && (
          <Panel position="top-left">
            <div aria-label="Connection legend" className="flex gap-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-[11px] text-[var(--color-fg-muted)]">
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden="true" className="w-5 border-t-2 border-[var(--color-fg)]" />
                Reference
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden="true" className="w-5 border-t-2 border-dashed border-[var(--color-fg-subtle)]" />
                Inferred
              </span>
            </div>
          </Panel>
        )}
        <div role="group" aria-label="Canvas controls">
          <Controls aria-label="" className="!border-[var(--color-border-strong)] !bg-[var(--color-surface)] max-sm:!bottom-auto max-sm:!top-0 max-lg:[&_button]:!h-10 max-lg:[&_button]:!w-10" />
        </div>
        <Panel position="top-right">
          <button
            type="button"
            onClick={tidyUp}
            disabled={animating || nodes.length === 0}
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
        <MiniMap
          pannable
          zoomable
          nodeColor={(n) =>
            n.type === "service"
              ? serviceAccent((n.data as ServiceNodeData).service)
              : "transparent"
          }
          maskColor="var(--color-canvas-mask)"
          className="!bg-[var(--color-bg-elevated)] max-sm:hidden"
        />
      </ReactFlow>
      {hoveredEdge && hoveredDescription && (
        <div
          role="tooltip"
          className="pointer-events-none fixed z-50 max-w-xs rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] px-3 py-2 text-xs text-[var(--color-fg)] shadow-lg"
          style={{
            left: Math.max(8, Math.min(hoveredEdge.x + 12, window.innerWidth - 332)),
            top: Math.max(8, Math.min(hoveredEdge.y + 12, window.innerHeight - 100)),
          }}
        >
          {hoveredDescription}
        </div>
      )}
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
          anchor={creation.screen}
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
