"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, ArrowRightFromLine, FlaskConical, Globe2, TriangleAlert } from "lucide-react";
import { ServiceIcon } from "@/components/ServiceIcon";
import { canvasAutoLayout } from "@/lib/canvas-auto-layout";
import { DEPLOY_LABELS, HEALTH_LABELS, MEMORY_WATCH } from "@/lib/replay/engine";
import type { ImpactPath, ReplayFrame, ReplayGraph, ReplayNode, ReplayReading } from "@/lib/replay/types";

type Props = {
  graph: ReplayGraph;
  frame: ReplayFrame;
  selected: string;
  onSelect: (id: string) => void;
  impacts: Map<string, ImpactPath>;
  simulated: ReadonlySet<string>;
};

type Point = { x: number; y: number };
const HEIGHT = 96;
const PAD = 26;
const HEALTH_COLORS = {
  running: "var(--color-ok)", "not-running": "var(--color-danger)", degraded: "var(--color-warn)",
  checking: "var(--color-info)", idle: "var(--color-fg-muted)", scaled: "var(--color-fg-muted)", unknown: "var(--color-fg-muted)",
};

// Reuse the canvas's cycle handling and ordering without touching saved layouts.
// On narrow screens the same ranks flow from top to bottom.
function layout({ nodes, edges }: ReplayGraph, available: number) {
  const vertical = available < 620;
  const width = vertical ? Math.max(144, Math.min(186, Math.floor((available - 46) / 2)))
    : Math.min(186, Math.floor((available - PAD * 2 - 96) / 3));
  const gap = vertical ? 36 : Math.min(94, Math.floor((available - width * 3 - PAD * 2) / 2));
  // Prefix opaque ids when passing them to a layout that uses object keys.
  const positions = canvasAutoLayout(
    nodes.map(({ id, name, kind }) => ({ id: `n${id}`, name, kind, width: vertical ? HEIGHT : width, height: vertical ? width - 22 : HEIGHT })),
    edges.map(({ source, target }) => ({ source: `n${source}`, target: `n${target}` })),
  );
  const columns = [...new Set(Object.values(positions).map(({ x }) => x))].sort((a, b) => a - b);
  const points = new Map(nodes.map(({ id }) => {
    const { x, y } = positions[`n${id}`];
    const rank = columns.indexOf(x);
    return [id, vertical ? { x: 14 + y, y: PAD + rank * (HEIGHT + gap) }
      : { x: PAD + rank * (width + gap), y: PAD + y }];
  }));
  return {
    vertical, width, points,
    canvasWidth: Math.max(0, ...[...points.values()].map(({ x }) => x + width + (vertical ? 14 : PAD))),
    canvasHeight: Math.max(0, ...[...points.values()].map(({ y }) => y + HEIGHT + PAD)),
  };
}

// Draw the arrowhead separately so inferred (dashed) links always have direction.
function wire(source: Point, target: Point, width: number, vertical: boolean) {
  const point = (x: number, y: number) => vertical ? `${y},${x}` : `${x},${y}`;
  const a = vertical ? source.y : source.x;
  const b = vertical ? target.y : target.x;
  const w = vertical ? HEIGHT : width;
  const y1 = vertical ? source.x + width / 2 : source.y + HEIGHT / 2;
  const y2 = vertical ? target.x + width / 2 : target.y + HEIGHT / 2;
  const direction = b > a || (a === b && y1 < y2) ? 1 : -1;
  const end = a === b ? -direction : direction;
  const x1 = a + (direction > 0 ? w : 0);
  const x2 = b + (end < 0 ? w : 0) - end * 5;
  const mid = a === b ? x1 + direction * 30 : (x1 + x2) / 2;
  return {
    line: `M${point(x1, y1)} C${point(mid, y1)} ${point(mid, y2)} ${point(x2, y2)}`,
    tip: `M${point(x2 - end * 5, y2 - 4)} L${point(x2, y2)} ${point(x2 - end * 5, y2 + 4)}`,
  };
}

function Evidence({ node, reading, impact, simulated }: {
  node: ReplayNode; reading?: ReplayReading; impact?: ImpactPath; simulated: boolean;
}) {
  const memory = reading?.memory;
  const errors = reading?.errors;
  const deploy = reading?.deploys.at(-1);
  return (
    <span className="flex items-center gap-1.5 text-[11px] text-[var(--color-fg-muted)]">
      {simulated ? (
        <span className="flex items-center gap-1 text-[var(--color-violet)]"><FlaskConical className="size-3" />Simulated loss</span>
      ) : impact ? (
        <span className="flex items-center gap-1 text-[var(--color-warn)]"><TriangleAlert className="size-3" />{impact.inferred ? "Possible risk" : "At risk"}</span>
      ) : deploy ? (
        <span className="truncate text-[var(--color-violet)]">Deploy {DEPLOY_LABELS[deploy.mark]}</span>
      ) : memory != null ? (
        <>
          RAM
          <span className="h-1 flex-1 overflow-hidden rounded-full bg-[var(--color-border-strong)]">
            <span className="block h-full rounded-full motion-safe:transition-[width]" style={{
              width: `${Math.min(100, memory)}%`, background: memory >= MEMORY_WATCH ? "var(--color-warn)" : "var(--color-teal)",
            }} />
          </span>
          <span className="font-mono">{Math.round(memory)}%</span>
        </>
      ) : <span className="truncate">{node.remote ? "Remote" : node.kind === "compose" ? "Compose" : node.kind === "database" ? "Database" : "Application"}</span>}
      {errors != null && errors > 0 && (
        <span className="ml-auto truncate tabular-nums text-[var(--color-danger)]">{errors} error<span className="sr-only"> line</span>{errors === 1 ? "" : "s"}</span>
      )}
    </span>
  );
}

export function ReplayMap({ graph, frame, selected, onSelect, impacts, simulated }: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(790);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setAvailable(Math.floor(entry.contentRect.width)));
    observer.observe(viewport.current!);
    return () => observer.disconnect();
  }, []);
  const { vertical, width, canvasWidth, canvasHeight, points } = useMemo(
    () => layout(graph, available), [graph, available],
  );
  // Jumping between incidents should reveal the selected card without scrolling
  // the page or moving keyboard focus away from the timeline.
  useEffect(() => {
    const area = viewport.current;
    const card = area?.querySelector<HTMLButtonElement>("button[aria-pressed=true]");
    if (!area || !card) return;
    if (card.offsetLeft < area.scrollLeft || card.offsetLeft + width > area.scrollLeft + area.clientWidth) {
      area.scrollLeft = card.offsetLeft - (area.clientWidth - width) / 2;
    }
    if (card.offsetTop < area.scrollTop || card.offsetTop + HEIGHT > area.scrollTop + area.clientHeight) {
      area.scrollTop = card.offsetTop - (area.clientHeight - HEIGHT) / 2;
    }
  }, [selected, available, width, canvasHeight, canvasWidth]);

  const names = new Map(graph.nodes.map(({ id, name }) => [id, name]));
  const highlighted = new Set<string>();
  for (const { ids } of impacts.values()) {
    for (let i = 1; i < ids.length; i++) highlighted.add(JSON.stringify([ids[i - 1], ids[i]]));
  }
  const connections = graph.edges.flatMap(({ source, target, kind }) => {
    const from = points.get(source);
    const to = points.get(target);
    if (!from || !to || source === target) return [];
    const key = JSON.stringify([source, target]);
    const projected = highlighted.has(key);
    const focused = source === selected || target === selected;
    const color = projected ? "var(--color-warn)" : focused ? "var(--color-violet)" : "var(--color-border-control)";
    return [{ source, target, kind, projected, color, key, ...wire(from, to, width, vertical) }];
  }).sort((a, b) => Number(a.projected) - Number(b.projected));

  return (
    <div role="group" aria-label="Service dependencies" className="min-w-0">
      <div
        ref={viewport}
        className="flex overflow-auto bg-[var(--color-bg)]"
        style={{
          height: vertical ? 412 : 310,
          backgroundImage: "radial-gradient(var(--color-canvas-dots) 0.85px, transparent 1px), radial-gradient(ellipse at center, var(--color-glow-brand), transparent 80%)",
          backgroundSize: "16px 16px, 100% 100%",
        }}
      >
        <div className="relative m-auto shrink-0" style={{ width: canvasWidth, height: canvasHeight }}>
          <svg aria-hidden="true" width={canvasWidth} height={canvasHeight} fill="none" strokeLinecap="round" strokeLinejoin="round">
            {connections.map(({ key, line, tip, kind, projected, color }) => (
              <g key={key} stroke={color} strokeWidth={projected ? 2.5 : 1.75}>
                {projected && <path d={line} strokeWidth={10} opacity={0.09} />}
                <path d={line} strokeDasharray={kind === "inferred" ? "4 5" : undefined} />
                <path d={tip} />
              </g>
            ))}
          </svg>
          {graph.nodes.map((node) => {
            const { x, y } = points.get(node.id)!;
            const reading = frame.readings.get(node.id);
            const health = reading?.health ?? "unknown";
            const statusColor = HEALTH_COLORS[health];
            const impact = impacts.get(node.id);
            const rehearsed = simulated.has(node.id);
            const active = selected === node.id;
            const edge = rehearsed ? "var(--color-violet)" : health === "not-running" ? statusColor
              : impact ? "var(--color-warn)" : "var(--color-border-control)";
            const routes = node.routes ? `${node.routes} configured route${node.routes === 1 ? "" : "s"}` : null;
            const uses = connections.filter((link) => link.source === node.id)
              .map(({ target, kind }) => `Uses ${names.get(target)} (${kind})`);
            return (
              <button
                type="button"
                key={node.id}
                aria-pressed={active}
                title={[node.name, routes, ...uses].filter(Boolean).join("\n")}
                onClick={() => onSelect(node.id)}
                className="absolute flex cursor-pointer flex-col justify-between rounded-xl border bg-[var(--color-surface)] px-2.5 py-2 text-left shadow-lg hover:bg-[var(--color-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--color-fg)] motion-safe:transition-colors"
                style={{
                  width, height: HEIGHT, left: x, top: y, borderColor: edge,
                  borderStyle: rehearsed || impact?.inferred ? "dashed" : "solid",
                  boxShadow: active ? "0 0 0 2px var(--color-bg), 0 0 0 4px var(--color-brand), 0 0 36px var(--color-brand-soft)" : undefined,
                  backgroundImage: `linear-gradient(115deg, color-mix(in srgb, ${edge} 8%, transparent), transparent 72%)`,
                }}
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <ServiceIcon icon={node.icon} accent="var(--color-violet)" size="size-6" rounded="rounded-md" />
                  <span className="truncate text-[13px] font-semibold">{node.name}</span>
                  {routes && <Globe2 aria-hidden="true" className="ml-auto size-3.5 shrink-0 text-[var(--color-info)]" />}
                  <span className="sr-only">{[routes, ...uses].filter(Boolean).join(". ")}</span>
                </div>
                <span className="flex items-center gap-1.5 text-[11px] font-medium" style={{ color: statusColor }}>
                  <span className="size-1.5 rounded-full bg-current" />
                  {HEALTH_LABELS[health]}
                  {reading?.running != null && reading.total != null && (
                    <span className="ml-auto font-mono text-[var(--color-fg-muted)]">{reading.running}/{reading.total}<span className="sr-only"> running</span></span>
                  )}
                </span>
                <Evidence node={node} reading={reading} simulated={rehearsed} impact={impact} />
              </button>
            );
          })}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-[var(--color-border-strong)] px-4 py-3 text-[11px] text-[var(--color-fg-muted)]">
        <span className="flex items-center gap-1.5"><ArrowRight aria-hidden="true" className="size-4" />Uses</span>
        <span className="flex items-center gap-1.5"><span className="w-5 border-t-2 border-dashed" />Inferred</span>
        <span className="flex items-center gap-1.5"><ArrowRightFromLine aria-hidden="true" className="size-3.5 text-[var(--color-warn)]" />Potential impact</span>
        <span className="flex items-center gap-1.5"><Globe2 aria-hidden="true" className="size-3.5 text-[var(--color-info)]" />Configured route</span>
        {(canvasWidth > available || canvasHeight > (vertical ? 412 : 310)) && (
          <span>Scroll the map to see more</span>
        )}
      </div>
    </div>
  );
}
