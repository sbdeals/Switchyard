import { memo } from "react";
import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { BrainCircuit } from "lucide-react";
import { aiProviderLabels, type AiNode } from "@/lib/ai-node";
import type { ProjectNode, Service } from "@/lib/dokploy";

export const AI_ACCENT = "var(--color-info)";
export const AI_HEIGHT = 128;
export const aiCanvasId = (node: AiNode) => `ai:${node.id}`;

const states = {
  online: { label: "Online", color: "ok" },
  degraded: { label: "Degraded", color: "warn" },
  offline: { label: "Offline", color: "danger" },
  unknown: { label: "Not checked", color: "idle" },
};

/** Filter by both IDs even on the all-projects canvas. Ignore orphaned links. */
export function aiCanvasGraph(nodes: AiNode[], projects: ProjectNode[], services: Service[]) {
  const cards = nodes.flatMap((model) => {
    const project = projects.find((p) => p.projectId === model.projectId);
    const env = project?.environments.find((e) => e.environmentId === model.environmentId);
    return project && env ? [{
      id: aiCanvasId(model), name: model.name, kind: "ai" as const, model,
      projectName: project.name, environmentName: env.name,
    }] : [];
  });
  const sources = new Map(services.map((s) => [s.id, s]));
  const edges = cards.flatMap(({ id, model }) => model.connectedServiceIds.flatMap((source) => {
    const service = sources.get(source);
    return service && service.kind !== "database" && service.projectId === model.projectId &&
      service.environmentId === model.environmentId
      ? [{ source, target: id, kind: "ai" as const, model }]
      : [];
  }));
  return { cards, edges };
}

type Card = ReturnType<typeof aiCanvasGraph>["cards"][number];
export type AiModelNodeData = { model: AiNode; scope: string };

export function aiFlowNode(card: Card, position: Node["position"], canEdit: boolean): Node<AiModelNodeData> {
  const { model } = card;
  const scope = `${card.projectName} / ${card.environmentName}`;
  const probe = model.lastProbe;
  const status = states[probe?.status ?? "unknown"].label;
  return {
    id: card.id,
    type: "ai",
    ariaRole: "button",
    ariaLabel: `${model.name}, AI model, ${scope}, ${aiProviderLabels[model.providerType]}, ${model.defaultModel}, ${status}${probe ? `, ${probe.latencyMs}ms` : ""} — open details`,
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
  const status = states[probe?.status ?? "unknown"];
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
        <span className="rounded-md bg-[var(--color-info-soft)] px-1.5 py-0.5 text-[var(--color-info)]">
          {aiProviderLabels[model.providerType]}
        </span>
        <span
          className="rounded-full px-1.5 py-0.5"
          style={{ color: `var(--color-${status.color})`, backgroundColor: `var(--color-${status.color}-soft)` }}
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
