"use client";

import { memo } from "react";
import { BaseEdge, EdgeText, getBezierPath, MarkerType, type Edge, type EdgeProps } from "@xyflow/react";
import { canvasItem, type FlowNode, type FlowWire } from "@/lib/canvas-flow";
import { CONNECTION_LABEL, HEALTH_META } from "@/lib/canvas-flow-display";

export type WireEdge = Edge<{ wire: FlowWire; description: string }, "flow">;

const connectionKind = { reference: "Reference", inferred: "Inferred", ai: "Model probe" };

export function canvasEdge(wire: FlowWire, nodes: Map<string, FlowNode>): WireEdge {
  const source = canvasItem(nodes.get(wire.source)!).name;
  const target = canvasItem(nodes.get(wire.target)!);
  const health = HEALTH_META[wire.health];
  const description = target.kind === "ai"
    ? `${source} is wired to ${target.name} (${target.model.defaultModel})`
    : wire.kind === "reference"
      ? `${source} references ${target.name}`
      : `Inferred from ${source} mentioning ${target.name} in its environment`;
  return {
    id: `${wire.source}->${wire.target}`,
    type: "flow",
    source: wire.source,
    target: wire.target,
    data: { wire, description },
    ariaLabel: [CONNECTION_LABEL[wire.type], health.label, description, ...wire.variables, wire.reason].join(", "),
    markerEnd: { type: MarkerType.ArrowClosed, color: health.color, width: 15, height: 15 },
    style: { stroke: health.color },
    deletable: false,
  };
}

export const FlowEdge = memo(function FlowEdge(props: EdgeProps<WireEdge>) {
  const { data, markerEnd, selected, style } = props;
  const [path, x, y] = getBezierPath(props);
  if (!data) return null;
  const { wire } = data;
  const { color, label } = HEALTH_META[wire.health];
  const warning = wire.health === "error" || wire.health === "degraded";
  const inferred = wire.kind === "inferred";
  const type = CONNECTION_LABEL[wire.type];
  return (
    <g opacity={style?.opacity}>
      <BaseEdge
        path={path}
        markerEnd={markerEnd}
        style={{ stroke: color, strokeWidth: selected ? 2.5 : 1.5, strokeDasharray: inferred ? "5 5" : undefined }}
      />
      {/* Only confirmed references have runtime observations at both endpoints. */}
      {wire.kind === "reference" && wire.health === "healthy" && (
        <path d={path} fill="none" stroke={color} strokeWidth={3.5} strokeLinecap="round" pointerEvents="none" className="flow-highlight" />
      )}
      <EdgeText
        x={x}
        y={y}
        label={wire.health === "healthy" && wire.kind !== "ai" ? type : `${type} · ${label}`}
        labelStyle={{ fill: color, fontSize: 11, fontWeight: 500 }}
        labelBgStyle={{
          fill: "var(--color-bg-elevated)",
          stroke: selected ? "var(--color-brand)" : warning ? color : "var(--color-border-strong)",
          strokeWidth: selected ? 2 : 1,
        }}
        labelBgPadding={[6, 4]}
        labelBgBorderRadius={6}
      />
    </g>
  );
});

export function FlowEdgeDetails({ edge, lifted, disabled, onOpenAi, onOpenVariables }: {
  edge: WireEdge;
  lifted: boolean;
  disabled?: boolean;
  onOpenAi?: () => void;
  onOpenVariables?: () => void;
}) {
  if (!edge.data) return null;
  const { wire, description } = edge.data;
  const health = HEALTH_META[wire.health];
  return (
    <div
      role={edge.selected ? "region" : "tooltip"}
      aria-label="Connection details"
      title=""
      tabIndex={edge.selected ? 0 : undefined}
      className={`absolute left-3 z-[6] max-h-[40%] w-80 max-w-[calc(100%-1.5rem)] overflow-y-auto overscroll-contain rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] px-3 py-2 text-xs wrap-anywhere shadow-lg sm:left-16 ${lifted ? "bottom-20" : "bottom-4"} ${edge.selected ? "focus-visible:outline-2 focus-visible:outline-[var(--color-brand)]" : "pointer-events-none"}`}
    >
      <div className="mb-1 flex items-center justify-between gap-2 font-medium">
        <span>{CONNECTION_LABEL[wire.type]} · {connectionKind[wire.kind]}</span>
        <span style={{ color: health.color }}>{health.label}</span>
      </div>
      <p>{description}</p>
      {wire.variables.length > 0 && <p className="mt-1 font-mono text-[11px]">{wire.variables.join(", ")}</p>}
      <p className="mt-1 text-[var(--color-fg-muted)]">{wire.reason}</p>
      {edge.selected && wire.kind === "ai" && (
        <div className="mt-2 flex flex-wrap gap-3 text-[var(--color-brand)]">
          {onOpenAi && <button type="button" disabled={disabled} onClick={onOpenAi} className="hover:underline disabled:opacity-50">Open AI node</button>}
          {onOpenVariables && <button type="button" disabled={disabled} onClick={onOpenVariables} className="hover:underline disabled:opacity-50">Service variables</button>}
        </div>
      )}
    </div>
  );
}
