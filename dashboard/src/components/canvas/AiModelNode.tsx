import { memo } from "react";
import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { BrainCircuit } from "lucide-react";
import { aiProviderLabels, type AiNode } from "@/lib/ai-node";
import { planBadge } from "@/lib/ai-nodes/connection";
import { aiProbeState, type AiCanvasGraph } from "@/lib/canvas-flow";
import { HEALTH_META } from "@/lib/canvas-flow-display";

export { aiCanvasGraph, aiCanvasId } from "@/lib/canvas-flow";
export const AI_ACCENT = "var(--color-info)";
export const AI_HEIGHT = 128;

type Card = AiCanvasGraph["cards"][number];
export type AiModelNodeData = { model: AiNode; scope: string };

export function aiFlowNode(card: Card, position: Node["position"], canEdit: boolean): Node<AiModelNodeData> {
  const { model } = card;
  const scope = `${card.projectName} / ${card.environmentName}`;
  const probe = model.lastProbe;
  const status = aiProbeState(probe).label;
  const badge = planBadge(model.plan);
  return {
    id: card.id,
    type: "ai",
    ariaRole: "button",
    ariaLabel: `${model.name}, AI model, ${scope}, ${aiProviderLabels[model.providerType]}, ${model.defaultModel}, ${status}${probe ? `, ${probe.latencyMs}ms` : ""}${badge ? ", planned " + badge : ""} — open details`,
    className: "rounded-xl focus-visible:!outline-2 focus-visible:!outline-offset-2 focus-visible:!outline-[var(--color-info)]",
    selectable: false, // Bulk lifecycle controls only apply to deployed services.
    draggable: canEdit ? undefined : false,
    deletable: false,
    initialHeight: AI_HEIGHT,
    position,
    data: { model, scope },
  };
}

export const AiModelNode = memo(function AiModelNode({ data }: NodeProps<Node<AiModelNodeData>>) {
  const { model, scope } = data;
  const probe = model.lastProbe;
  const status = aiProbeState(probe);
  const health = HEALTH_META[status.health];
  const badge = planBadge(model.plan);
  return (
    <div className="nokey w-60 cursor-pointer rounded-xl border border-[var(--color-info)] bg-[var(--color-surface)] p-3 transition-colors hover:bg-[var(--color-surface-hover)]">
      <Handle type="target" isConnectable={false} position={Position.Left} style={{ background: AI_ACCENT, border: "none" }} />
      <div className="flex items-center gap-2.5">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-[var(--color-info-soft)] text-[var(--color-info)]">
          <BrainCircuit className="size-5" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <div className="truncate text-sm font-medium" title={model.name}>{model.name}</div>
          <div className="truncate text-[10px] text-[var(--color-fg-subtle)]" title={scope}>{scope}</div>
        </div>
      </div>
      <div className="mt-2 flex items-center justify-between gap-1.5 text-[10px] font-medium">
        <span className="truncate rounded-md bg-[var(--color-info-soft)] px-1.5 py-0.5 text-[var(--color-info)]"
          title={aiProviderLabels[model.providerType]}>
          {aiProviderLabels[model.providerType]}
        </span>
        {badge && (
          <span className="shrink-0 rounded-md bg-[var(--color-code-bg)] px-1.5 py-0.5 text-fg-muted"
            title="Planned hardware or privacy goal. The connection test checks reachability only.">{badge}</span>
        )}
        <span
          className="shrink-0 rounded-full px-1.5 py-0.5"
          style={{ color: health.color, backgroundColor: health.soft }}
          title={probe ? `Checked ${new Date(probe.checkedAt).toLocaleString()}` : undefined}
        >
          {status.label}
        </span>
      </div>
      <div className="mt-2 flex items-center justify-between gap-2 text-[11px]">
        <code className="truncate rounded-full bg-[var(--color-code-bg)] px-2 py-0.5" title={model.defaultModel}>{model.defaultModel}</code>
        {probe && <span className="tabular-nums text-[var(--color-fg-muted)]">{probe.latencyMs}ms</span>}
      </div>
    </div>
  );
});
