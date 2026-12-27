"use client";

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import {
  ArrowRight, BrainCircuit, ChartNoAxesCombined, Contact, CreditCard, Database,
  ExternalLink, Globe, HardDrive, Info, Mail, Minus, Network, Phone, Plus, Scan, Users, Webhook, Zap,
} from "lucide-react";
import { NODE_ROLES } from "@/lib/canvas-node-roles";
import { resolveServiceDisplay } from "@/lib/service-meta";
import { getServicePublicUrls, serviceRoleLabel } from "@/lib/service-public-url";
import { buildServiceWireDiagram, type ServiceWireInputs, type WireNode } from "@/lib/service-wire-diagram";
import {
  fitWireView, isWireDrag, MAX_ZOOM, MIN_ZOOM, moveWireView, wirePath, zoomWireView,
  type Point, type WireView,
} from "@/lib/service-wire-viewport";
import styles from "./ServiceWireDiagram.module.css";

const icons = {
  HTTP: Globe, HTTPS: Globe, "Local AI": BrainCircuit, AI: BrainCircuit, Events: Zap,
  Analytics: ChartNoAxesCombined, Payments: CreditCard, Voice: Phone, Webhook, Storage: HardDrive,
  CRM: Contact, Email: Mail, Data: Network, SQL: Database, Redis: Database, MongoDB: Database,
};

const limit = 6;
type Side = "upstream" | "downstream";
const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand";

function translate(point?: Point) {
  return point ? `translate(${point.x}px, ${point.y}px)` : undefined;
}

type Gesture = {
  pointerId: number;
  node: string | null;
  start: Point;
  initial: WireView;
  moved: boolean;
};

function useWireViewport(enabled: boolean) {
  const viewport = useRef<HTMLDivElement>(null);
  const [view, setView] = useState(fitWireView);
  const gesture = useRef<Gesture | null>(null);
  const suppressClick = useRef(false);

  useEffect(() => {
    const canvas = viewport.current;
    if (!canvas) return;
    // A native, non-passive listener can cancel pinch/browser zoom locally.
    // Ordinary wheel events always continue to the drawer.
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      if (gesture.current) return;
      const rect = canvas.getBoundingClientRect();
      const anchor = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
      const factor = Math.exp(-event.deltaY * unit * 0.002);
      setView(current => zoomWireView(current, current.zoom * factor, anchor));
    };
    canvas.addEventListener("wheel", wheel, { passive: false });
    return () => canvas.removeEventListener("wheel", wheel);
  }, [enabled]);

  function zoom(step: number) {
    const canvas = viewport.current;
    if (!canvas || gesture.current) return;
    const center = { x: canvas.clientWidth / 2, y: canvas.clientHeight / 2 };
    setView(current => zoomWireView(current, step ? current.zoom + step : 1, center));
  }

  function start(event: PointerEvent, node: string | null) {
    if (event.button !== 0 || !event.isPrimary || gesture.current) return;
    // Capture on the button itself to preserve native click/keyboard activation.
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current = {
      pointerId: event.pointerId, node, initial: view, moved: false,
      start: { x: event.clientX, y: event.clientY },
    };
  }

  function move(event: PointerEvent) {
    const drag = gesture.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const delta = { x: event.clientX - drag.start.x, y: event.clientY - drag.start.y };
    drag.moved = isWireDrag(delta, drag.moved);
    if (!drag.moved) return;
    setView(moveWireView(drag.initial, drag.node, delta));
  }

  function finish(event: PointerEvent) {
    const drag = gesture.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (event.type === "pointerup") move(event);
    else if (drag.moved) setView(drag.initial);
    suppressClick.current = drag.moved;
    gesture.current = null;
    // The browser releases capture automatically on pointerup / pointercancel.
  }

  function onKeyDown(event: KeyboardEvent, node: string | null) {
    if (event.ctrlKey || event.metaKey || event.altKey || gesture.current) return;
    const step = event.shiftKey ? 24 : 8;
    const delta = { x: 0, y: 0 };
    switch (event.key) {
      case "ArrowLeft": delta.x = -step; break;
      case "ArrowRight": delta.x = step; break;
      case "ArrowUp": delta.y = -step; break;
      case "ArrowDown": delta.y = step; break;
      case "+":
      case "=": zoom(0.1); break;
      case "-": zoom(-0.1); break;
      case "0": setView(fitWireView()); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (delta.x || delta.y) setView(current => moveWireView(current, node, delta));
  }

  function nodeEvents(key: string) {
    return {
      onPointerDown: (event: PointerEvent) => start(event, key),
      onKeyDown: (event: KeyboardEvent) => onKeyDown(event, key),
    };
  }

  return {
    view, zoom, nodeEvents, fit: () => setView(fitWireView()),
    canvasEvents: {
      ref: viewport,
      onPointerDownCapture() {
        // A cancelled touch drag may never dispatch a click. Don't consume
        // the next interaction, including a click on the separate Open link.
        suppressClick.current = false;
      },
      onPointerDown(event: PointerEvent) {
        if (!(event.target as Element).closest("button, a")) start(event, null);
      },
      onPointerMove: move,
      onPointerUp: finish,
      onPointerCancel: finish,
      onLostPointerCapture: finish,
      onClickCapture(event: React.MouseEvent) {
        if (event.detail && suppressClick.current) {
          suppressClick.current = false;
          event.preventDefault();
          event.stopPropagation();
        }
      },
      onKeyDown: (event: KeyboardEvent) => onKeyDown(event, null),
      onFocusCapture(event: React.FocusEvent<HTMLDivElement>) {
        // Tab can land on a card outside the clipped, panned view.
        if (gesture.current || event.target === event.currentTarget || !event.target.matches(":focus-visible")) return;
        const canvas = event.currentTarget.getBoundingClientRect();
        const card = (event.target.querySelector(`.${styles.node}`) ?? event.target).getBoundingClientRect();
        const x = card.width > canvas.width - 8 ? canvas.left + 4 - card.left
          : Math.max(0, canvas.left + 4 - card.left) + Math.min(0, canvas.right - 4 - card.right);
        const y = card.height > canvas.height - 8 ? canvas.top + 4 - card.top
          : Math.max(0, canvas.top + 4 - card.top) + Math.min(0, canvas.bottom - 4 - card.bottom);
        if (x || y) setView(current => moveWireView(current, null, { x, y }));
      },
    },
  };
}

// Observe the untransformed gap beside each list. Its height follows expansion
// and its width follows the drawer, without any layout reads during a drag.
function Wires({ nodes, side, offsets, active }: {
  nodes: WireNode[]; side: Side; offsets: WireView["offsets"]; active?: string;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const arrow = useId();
  const [lane, setLane] = useState({ width: 100, height: 100, stacked: false });
  useEffect(() => {
    const element = svg.current!;
    const observer = new ResizeObserver(([{ contentRect: { width, height } }]) => {
      if (width && height) setLane({ width, height, stacked: getComputedStyle(element).getPropertyValue("--stacked") === "1" });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <svg ref={svg} aria-hidden="true" className={styles.wires} viewBox={`0 0 ${lane.width} ${lane.height}`} preserveAspectRatio="none" fill="none">
      <defs>
        <marker id={arrow} markerUnits="userSpaceOnUse" markerWidth="6" markerHeight="8" refX="6" refY="4" orient="auto">
          <path d="M0 1 L6 4 L0 7Z" stroke="none" fill="var(--color-fg-subtle)" />
        </marker>
      </defs>
      {nodes.map((node, index) => {
        const key = `${side}:${node.id}`;
        const path = wirePath(lane, side === "upstream", index, nodes.length, offsets[key], offsets.focal);
        return (
          <g key={node.id} data-active={active === key}>
            <path d={path} markerEnd={`url(#${arrow})`} />
            <path key={active === key ? "highlight" : "entry"} className={styles.pulse} d={path} />
          </g>
        );
      })}
    </svg>
  );
}

type DiagramProps = ServiceWireInputs & {
  onSelectService: (id: string) => void;
  onConnect: () => void;
};

export function ServiceWireDiagram(props: DiagramProps) {
  // A service change clears gestures, pinned details, expansion and all offsets.
  return <Diagram key={props.service.id} {...props} />;
}

function Diagram({ service, services, graph, aiNodes, wires, onSelectService, onConnect }: DiagramProps) {
  const nodes = useMemo(() => buildServiceWireDiagram({ service, services, graph, aiNodes, wires }),
    [service, services, graph, aiNodes, wires]);
  const [expanded, setExpanded] = useState({ upstream: false, downstream: false });
  const [preview, setPreview] = useState<string>();
  const [pinned, setPinned] = useState<string>();
  const active = preview ?? pinned;
  const count = nodes.upstream.length + nodes.downstream.length;
  const { view, zoom, fit, nodeEvents, canvasEvents } = useWireViewport(!!count);
  const instructions = useId();
  const percentage = Math.round(view.zoom * 100);
  const [url] = getServicePublicUrls(service);
  const role = serviceRoleLabel(service);
  const status = resolveServiceDisplay(service.status, service.runtime, service);
  const visible = {
    upstream: expanded.upstream ? nodes.upstream : nodes.upstream.slice(0, limit),
    downstream: expanded.downstream ? nodes.downstream : nodes.downstream.slice(0, limit),
  };
  const detail = active === "focal"
    ? { label: service.name, detail: [role, status.label, status.detail].filter(Boolean).join(" · ") }
    : visible.upstream.find(node => `upstream:${node.id}` === active)
      ?? visible.downstream.find(node => `downstream:${node.id}` === active);

  function heading(side: Side) {
    const upstream = side === "upstream";
    const all = nodes[side];
    return (
      <div className={styles.heading} data-side={side} data-empty={!all.length}>
        <h4 className="text-xs font-medium text-fg-muted">
          <span className="sr-only">{upstream ? "Upstream" : "Downstream"} · </span>
          {upstream ? "Needs & receives from" : "Feeds & powers"}
        </h4>
        {all.length > limit && (
          <button type="button" className={`rounded-full border border-border-strong bg-surface px-2 py-1 text-xs font-medium text-brand hover:bg-surface-hover ${focus}`}
            aria-expanded={expanded[side]} onClick={() => {
              setExpanded({ ...expanded, [side]: !expanded[side] });
              setPinned(undefined);
            }}>
            {expanded[side] ? "Show less" : `+${all.length - limit} more`}
          </button>
        )}
      </div>
    );
  }

  function column(side: Side) {
    const rows = visible[side];
    return (
      <div className={styles.column} data-side={side} data-empty={!rows.length}>
        {rows.length ? (
          <div className={styles.list}>
            <Wires nodes={rows} side={side} offsets={view.offsets} active={active} />
            {rows.map(node => {
              const key = `${side}:${node.id}`;
              const Icon = node.role ? NODE_ROLES[node.role].icon : node.id === "traffic" ? Users : icons[node.protocol];
              const topics = node.topics;
              return (
                <button key={node.id} type="button" className={styles.row}
                  style={{ transform: translate(view.offsets[key]) }} {...nodeEvents(key)}
                  aria-label={`${node.serviceId ? "View service " : ""}${node.label} · ${node.detail}`}
                  aria-pressed={node.serviceId ? undefined : pinned === key}
                  data-active={active === key}
                  onMouseEnter={() => setPreview(key)} onMouseLeave={() => setPreview(undefined)}
                  onFocus={() => setPreview(key)} onBlur={() => setPreview(undefined)}
                  onClick={() => {
                    if (node.serviceId) onSelectService(node.serviceId);
                    else setPinned(pinned === key ? undefined : key);
                  }}>
                  <span className={styles.node}>
                    <Icon aria-hidden="true" className="size-4 shrink-0 text-fg-muted" />
                    <span className="min-w-0">
                      <span className="line-clamp-2 text-xs font-medium [overflow-wrap:anywhere]">{node.label}</span>
                      {node.badge && <span className="block truncate text-xs text-brand">{node.badge}</span>}
                    </span>
                  </span>
                  <span className={styles.edge}>
                    <span className={styles.pill}>
                      {topics ? (
                        <>
                          <span className="line-clamp-2 text-center [overflow-wrap:anywhere]">{topics[0].replaceAll(".", ".\u200b")}</span>
                          {topics.length > 1 && ` +${topics.length - 1}`}
                        </>
                      ) : node.protocol}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          <span className={styles.none}>{side === "upstream" ? "No inputs yet" : "No outputs yet"}</span>
        )}
      </div>
    );
  }

  return (
    <section aria-label="Service connections" className={styles.diagram}>
      <div className={styles.header}>
        <div className={styles.title}>
          <Network aria-hidden="true" className="size-4 text-fg-muted" />
          <h3 className="text-sm font-semibold">Connections</h3>
          {!!count && <span className="text-xs tabular-nums text-fg-subtle">{nodes.upstream.length} in · {nodes.downstream.length} out</span>}
        </div>
        {!!count && (
          <div className={styles.controls} role="group" aria-label="Diagram controls">
            <button type="button" aria-label="Zoom out" title="Zoom out (− or Ctrl/⌘ + scroll)" disabled={view.zoom <= MIN_ZOOM} onClick={() => zoom(-0.1)}>
              <Minus aria-hidden="true" size={16} />
            </button>
            <button type="button" aria-label={`Reset zoom to 100% (currently ${percentage}%)`} title="Reset zoom to 100%" onClick={() => zoom(0)}>
              {percentage}%
            </button>
            <button type="button" aria-label="Zoom in" title="Zoom in (+ or Ctrl/⌘ + scroll)" disabled={view.zoom >= MAX_ZOOM} onClick={() => zoom(0.1)}>
              <Plus aria-hidden="true" size={16} />
            </button>
            <button type="button" aria-label="Fit and reset layout" title="Fit and reset layout (0)" onClick={fit}>
              <Scan aria-hidden="true" size={16} />
            </button>
          </div>
        )}
      </div>
      {count ? (
        <>
          <div className={styles.headings}>
            {heading("upstream")}
            {heading("downstream")}
          </div>
          <span id={instructions} className="sr-only">
            Drag nodes to move them or drag the background to pan. Use arrow keys to move,
            plus or minus to zoom, and 0 to fit. Hold Ctrl or Command while scrolling to zoom at the pointer.
          </span>
          <div className={styles.viewport} role="group" aria-label="Connection diagram" tabIndex={0}
            aria-describedby={instructions} {...canvasEvents}>
            <div className={styles.flow} style={{ transform: `${translate(view.pan)} scale(${view.zoom})` }}>
              {column("upstream")}
              <div className={styles.focal} style={{ transform: translate(view.offsets.focal) }}>
                <button type="button" {...nodeEvents("focal")} aria-pressed={pinned === "focal"}
                  aria-label={`Inspect ${service.name} · ${role} · ${status.label}`}
                  onClick={() => setPinned(pinned === "focal" ? undefined : "focal")}>
                  <span className="rounded-md bg-brand-soft px-2 py-1 text-xs font-medium text-brand">{role}</span>
                  <span className="line-clamp-2 max-w-full text-center text-sm font-semibold [overflow-wrap:anywhere]" title={service.name}>{service.name}</span>
                  <span className="inline-flex items-center gap-1.5 text-xs text-fg-muted" title={status.detail}>
                    <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full" style={{ backgroundColor: status.color }} />
                    {status.label}
                    {status.detail && <span className="sr-only"> · {status.detail}</span>}
                  </span>
                </button>
                {url && (
                  <a href={url} target="_blank" rel="noopener noreferrer" aria-label={`Open ${role}`}
                    className={`relative inline-flex items-center justify-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-brand transition-colors hover:bg-brand-soft ${focus}`}>
                    Open <ExternalLink aria-hidden="true" className="size-3" />
                  </a>
                )}
              </div>
              {column("downstream")}
            </div>
          </div>
          {/* Keep the strip's hit area stable when a preview wraps to two lines. */}
          <div className="sticky bottom-0 flex h-12 items-center gap-2 border-t border-border bg-surface px-3 py-2 text-xs text-fg-muted">
            <Info aria-hidden="true" className="size-3.5 shrink-0 text-fg-subtle" />
            <p className="max-h-8 overflow-auto [overflow-wrap:anywhere]" role="status">
              {detail ? <><span className="font-medium text-fg">{detail.label}</span> · {detail.detail}</>
                : "Select a service to open it or an integration for details."}
            </p>
          </div>
        </>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 p-3 text-xs text-fg-muted">
          <p>No connections yet.</p>
          <button type="button" className={`inline-flex items-center gap-1 rounded-md bg-brand-soft px-2 py-1.5 font-medium text-brand hover:underline ${focus}`}
            onClick={onConnect}>
            {service.kind === "database" ? "Connect an app" : "Add a domain"}
            <ArrowRight aria-hidden="true" className="size-3.5" />
          </button>
        </div>
      )}
    </section>
  );
}
