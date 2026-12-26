"use client";

import { memo, useId, useImperativeHandle, useRef, useState, type Ref } from "react";
import { Activity, ArrowDown, ArrowUpRight, ChevronDown, CircleAlert, TriangleAlert } from "lucide-react";
import { canvasItem, type CanvasFlow, type FlowNode, type FlowTab, type FlowWire } from "@/lib/canvas-flow";
import { CONNECTION_LABEL, HEALTH_META } from "@/lib/canvas-flow-display";
import { NODE_ROLES } from "@/lib/canvas-node-roles";
import type { Service } from "@/lib/dokploy";

interface FlowHealthPanelProps {
  flow: CanvasFlow;
  onJump: (service: Service, tab: FlowTab) => void;
  onSelectAi?: (id: string) => void;
  disabled?: boolean;
}

const issueLimit = 5;
const rowClass = "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-[var(--color-surface-hover)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand)] disabled:opacity-50";

function jumpTarget(node: FlowNode, { onJump, onSelectAi }: FlowHealthPanelProps, tab?: FlowTab) {
  if ("card" in node) {
    return { label: "AI node", open: onSelectAi && (() => onSelectAi(node.card.model.id)) };
  }
  const target = tab ?? node.tab;
  return { label: target, open: () => onJump(node.service, target) };
}

export type FlowHealthHandle = { open: () => void };

export function FlowHealthPanel({ ref, ...props }: FlowHealthPanelProps & { ref?: Ref<FlowHealthHandle> }) {
  const { flow } = props;
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const issues = flow.issues.length;
  const severity = HEALTH_META[flow.counts.error ? "error" : "degraded"];
  const label = `Flow & Health, ${issues} ${issues === 1 ? "issue" : "issues"}`;

  // The launcher should always reveal this panel, even if already open.
  useImperativeHandle(ref, () => ({
    open() {
      setOpen(true);
      trigger.current?.focus();
    },
  }), []);

  return (
    <div
      title=""
      className="pointer-events-none absolute inset-0 z-10 text-xs"
      onKeyDown={(event) => {
        if (open && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          trigger.current?.focus();
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        aria-label={label}
        aria-controls={panelId}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="pointer-events-auto absolute top-[15px] right-30 inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface)] px-2 py-2 font-medium text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-fg)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand)] aria-expanded:text-[var(--color-fg)] sm:px-3"
      >
        <Activity aria-hidden="true" className="size-3.5" />
        <span className="max-[400px]:hidden">Flow &amp; Health</span>
        <span className="min-[400px]:hidden">Flow</span>
        {issues > 0 && (
          <span className="rounded-md px-1.5 text-[11px] tabular-nums" style={{ backgroundColor: severity.soft, color: severity.color }}>
            {issues}
          </span>
        )}
        <ChevronDown aria-hidden="true" className={`size-3.5 max-sm:hidden ${open ? "rotate-180" : ""}`} />
      </button>
      <section
        id={panelId}
        aria-label="Flow & Health"
        hidden={!open}
        tabIndex={0}
        className="sy-enter pointer-events-auto absolute top-16 right-4 max-h-[min(36rem,calc(100%-5rem))] w-88 max-w-[calc(100%-2rem)] overflow-y-auto overscroll-contain rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] p-3 shadow-xl focus-visible:outline-2 focus-visible:outline-[var(--color-brand)]"
      >
        {open && <FlowDetails {...props} />}
      </section>
    </div>
  );
}

// Keep path lists out of the render loop while dragging nodes or hovering edges.
const FlowDetails = memo(function FlowDetails(props: FlowHealthPanelProps) {
  const { flow, disabled } = props;
  const [allIssues, setAllIssues] = useState(false);
  const issues = allIssues ? flow.issues : flow.issues.slice(0, issueLimit);
  const wires = new Map(flow.wires.map((wire) => [wireKey(wire.source, wire.target), wire]));
  const hasModels = [...flow.nodes.values()].some((node) => "card" in node);
  return (
    <>
      <h3 className="mb-1 font-semibold">Flowprint · Service health</h3>
      <p className="mb-3 leading-relaxed text-fg-muted">
        Follow connections between {hasModels ? "services and AI models" : "services"}.
        {issues.length > 0 && " Select an issue to see where to fix it."}
      </p>
      <dl aria-live="polite" aria-atomic="true" className="grid grid-cols-4 rounded-lg bg-[var(--color-surface)] py-2 text-center">
        {(["healthy", "degraded", "error", "idle"] as const).map((state) => (
          <div key={state} className="flex flex-col-reverse">
            <dt className="text-[11px] text-[var(--color-fg-muted)]">{HEALTH_META[state].label}</dt>
            <dd className="text-sm font-semibold tabular-nums" style={{ color: HEALTH_META[state].color }}>{flow.counts[state]}</dd>
          </div>
        ))}
      </dl>
      {flow.counts.idle > 0 && (
        <p className="mt-1.5 text-xs text-fg-muted">Idle services may be stopped, waiting for their first launch or missing runtime data.</p>
      )}
      {hasModels && (
        <p className="mt-1.5 text-[11px] text-[var(--color-fg-muted)]">
          AI connections show the latest check. Idle models are unchecked. Open an AI node to review or retry the check.
        </p>
      )}
      {flow.nodes.size === 0 && <p className="mt-3 text-[var(--color-fg-muted)]">No services in this view.</p>}

      {issues.length > 0 && (
        <>
          <h3 className="mt-4 mb-1 font-semibold">Needs attention</h3>
          <ul>
            {issues.map((issue, index) => {
              const { message, health } = issue;
              const id = issue.kind === "probe" ? issue.nodeId : issue.serviceId;
              const node = flow.nodes.get(id)!;
              const item = canvasItem(node);
              const jump = jumpTarget(node, props, issue.kind === "probe" ? undefined : issue.tab);
              const Icon = health === "error" ? CircleAlert : TriangleAlert;
              return (
                <li key={`${id}-${index}`}>
                  <button type="button" disabled={disabled || !jump.open} onClick={jump.open} className={rowClass}>
                    <Icon aria-hidden="true" className="size-3.5 shrink-0 self-start" color={HEALTH_META[health].color} />
                    <span className="min-w-0 flex-1">
                      <span className="sr-only">{HEALTH_META[health].label} · </span>
                      <span className="block truncate font-medium">
                        {item.name} <span className="font-normal text-[var(--color-fg-muted)]">· {item.projectName} / {item.environmentName}</span>
                      </span>
                      <span className="block text-[11px] wrap-anywhere text-[var(--color-fg-muted)]">{message}</span>
                    </span>
                    <span className="sr-only">Open</span>
                    <span className="text-[11px] text-[var(--color-brand)] capitalize">{jump.label}</span>
                    <ArrowUpRight aria-hidden="true" className="-ml-1 size-3 shrink-0 text-[var(--color-brand)]" />
                  </button>
                </li>
              );
            })}
          </ul>
          {flow.issues.length > issueLimit && (
            <button type="button" aria-expanded={allIssues} onClick={() => setAllIssues(!allIssues)} className="rounded px-2 py-1 text-[var(--color-brand)] hover:underline">
              {allIssues ? "Show fewer issues" : `Show all ${flow.issues.length} issues`}
            </button>
          )}
        </>
      )}

      {flow.paths.length > 0 && (
        <>
          <h3 className="mt-4 font-semibold">{hasModels ? "Service and AI paths" : "Service paths"}</h3>
          <p className="mt-1 text-[11px] text-[var(--color-fg-muted)]">
            Arrows point to dependencies. Motion marks references with running endpoints. Health includes configuration warnings.
          </p>
          {flow.truncated && <p className="mt-1 text-[var(--color-warn)]">Showing a subset of paths in this large graph.</p>}
          {flow.paths.map((path) => (
            <ServicePath key={JSON.stringify(path)} path={path} wires={wires} {...props} />
          ))}
        </>
      )}
    </>
  );
});

function wireKey(source: string, target: string) {
  return JSON.stringify([source, target]);
}

function ServicePath(props: FlowHealthPanelProps & {
  path: string[];
  wires: Map<string, FlowWire>;
}) {
  const { path, flow, wires, disabled } = props;
  const { projectName, environmentName } = canvasItem(flow.nodes.get(path[0])!);
  const cycle = path.length !== new Set(path).size;
  return (
    <div className="mt-2 rounded-lg border border-[var(--color-border-strong)] p-1">
      <p className="truncate px-2 py-1 text-[11px] text-[var(--color-fg-muted)]">
        {cycle ? "Cycle · " : path.length === 1 ? "Standalone · " : ""}{projectName} / {environmentName}
      </p>
      <ol>
        {path.map((id, i) => {
          const node = flow.nodes.get(id)!;
          const { role, health, reason } = node;
          const item = canvasItem(node);
          const wire = i > 0 ? wires.get(wireKey(path[i - 1], id)) : undefined;
          const wiredToModel = i + 1 < path.length && wires.get(wireKey(id, path[i + 1]))?.kind === "ai";
          const reviewWiring = wiredToModel && "service" in node && !node.issues.length;
          const jump = jumpTarget(node, props, reviewWiring ? "variables" : undefined);
          const RoleIcon = NODE_ROLES[role].icon;
          return (
            <li key={i}>
              {wire && (
                <div className="flex items-center gap-2 px-2 text-[11px] text-[var(--color-fg-muted)]" title={wire.reason}>
                  <ArrowDown aria-hidden="true" className="size-3.5" />
                  <span>{wire.kind === "inferred" && "Inferred "}{CONNECTION_LABEL[wire.type]}</span>
                  <span style={{ color: HEALTH_META[wire.health].color }}>{HEALTH_META[wire.health].label}</span>
                  <span className="sr-only">{wire.reason}</span>
                </div>
              )}
              <button
                type="button"
                className={rowClass}
                disabled={disabled || !jump.open}
                title={`${item.name} · ${reason} · Open ${jump.label}`}
                aria-label={`${item.name}, ${item.projectName} / ${item.environmentName}, ${NODE_ROLES[role].label}, ${HEALTH_META[health].label}, ${reason}. Open ${jump.label}`}
                onClick={jump.open}
              >
                <RoleIcon aria-hidden="true" className="size-3.5 shrink-0" color={NODE_ROLES[role].accent} />
                <span className="flex-1 truncate font-medium">{item.name}</span>
                {(wiredToModel || item.kind === "ai") && (
                  <span className="text-[11px] text-[var(--color-brand)] capitalize">{jump.label}</span>
                )}
                <span className="rounded px-1.5 py-0.5 text-[11px]" style={{ color: HEALTH_META[health].color, backgroundColor: HEALTH_META[health].soft }}>
                  {HEALTH_META[health].label}
                </span>
                <ArrowUpRight aria-hidden="true" className="size-3 shrink-0 text-[var(--color-fg-muted)]" />
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
