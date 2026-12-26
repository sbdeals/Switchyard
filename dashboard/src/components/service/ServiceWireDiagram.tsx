"use client";

import { useMemo, useState } from "react";
import {
  ArrowRight, BrainCircuit, ChartNoAxesCombined, Contact, CreditCard, Database,
  ExternalLink, Globe, HardDrive, Info, Mail, Network, Phone, Users, Webhook, Zap,
} from "lucide-react";
import { NODE_ROLES } from "@/lib/canvas-node-roles";
import type { Service } from "@/lib/dokploy";
import { resolveServiceDisplay } from "@/lib/service-meta";
import { getServicePublicUrls, serviceRoleLabel } from "@/lib/service-public-url";
import { buildServiceWireDiagram, type ServiceWireInputs, type WireNode } from "@/lib/service-wire-diagram";
import styles from "./ServiceWireDiagram.module.css";

const icons = {
  HTTP: Globe, HTTPS: Globe, "Local AI": BrainCircuit, AI: BrainCircuit, Events: Zap,
  Analytics: ChartNoAxesCombined, Payments: CreditCard, Voice: Phone, Webhook, Storage: HardDrive,
  CRM: Contact, Email: Mail, Data: Network, SQL: Database, Redis: Database, MongoDB: Database,
};

const limit = 6;
type Side = "upstream" | "downstream";
const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand";

function FocalNode({ service }: { service: Service }) {
  const [url] = getServicePublicUrls(service);
  const role = serviceRoleLabel(service);
  const status = resolveServiceDisplay(service.status, service.runtime, service);
  return (
    <div className={styles.focal}>
      <span className="rounded-md bg-brand-soft px-2 py-1 text-xs font-medium text-brand">{role}</span>
      <p className="line-clamp-2 max-w-full text-center text-sm font-semibold [overflow-wrap:anywhere]" title={service.name}>{service.name}</p>
      <span className="inline-flex items-center gap-1.5 text-xs text-fg-muted" title={status.detail}>
        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full" style={{ backgroundColor: status.color }} />
        {status.label}
        {status.detail && <span className="sr-only"> · {status.detail}</span>}
      </span>
      {url && (
        <a href={url} target="_blank" rel="noopener noreferrer" aria-label={`Open ${role}`}
          className={`inline-flex items-center justify-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-brand transition-colors hover:bg-brand-soft ${focus}`}>
          Open <ExternalLink aria-hidden="true" className="size-3" />
        </a>
      )}
    </div>
  );
}

// Each side shares one viewBox with its list. The path's outer endpoint
// always meets the row midpoint, even after a resize or expansion.
function Wires({ nodes, upstream, active }: { nodes: WireNode[]; upstream: boolean; active?: string }) {
  return (
    <svg aria-hidden="true" className={styles.wires} viewBox="0 0 100 100" preserveAspectRatio="none" fill="none">
      {nodes.map((node, index) => {
        const y = (index + 0.5) * 100 / nodes.length;
        const horizontal = upstream
          ? `M0 ${y} H42 C80 ${y} 66 50 100 50`
          : `M0 50 C34 50 20 ${y} 58 ${y} H100`;
        const vertical = upstream
          ? `M0 ${y} H45 C90 ${y} 88 ${y} 88 100`
          : `M12 0 C12 ${y} 10 ${y} 55 ${y} H100`;
        return (
          <g key={node.id} data-active={active === node.id}>
            <path className={styles.horizontal} d={horizontal} />
            <path className={styles.vertical} d={vertical} />
            <g key={active === node.id ? "highlight" : "entry"} className={styles.pulse}>
              <path className={styles.horizontal} d={horizontal} />
              <path className={styles.vertical} d={vertical} />
            </g>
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

export function ServiceWireDiagram({ service, services, graph, aiNodes, wires, onSelectService, onConnect }: DiagramProps) {
  const nodes = useMemo(() => buildServiceWireDiagram({ service, services, graph, aiNodes, wires }),
    [service, services, graph, aiNodes, wires]);
  const [expanded, setExpanded] = useState({ upstream: false, downstream: false });
  const [preview, setPreview] = useState<string>();
  const [pinned, setPinned] = useState<string>();
  const active = preview ?? pinned;
  const count = nodes.upstream.length + nodes.downstream.length;
  const visible = {
    upstream: expanded.upstream ? nodes.upstream : nodes.upstream.slice(0, limit),
    downstream: expanded.downstream ? nodes.downstream : nodes.downstream.slice(0, limit),
  };
  const detail = visible.upstream.find(node => `upstream:${node.id}` === active)
    ?? visible.downstream.find(node => `downstream:${node.id}` === active);

  function column(side: Side) {
    const upstream = side === "upstream";
    const all = nodes[side];
    const rows = visible[side];
    return (
      <div className={styles.column} data-side={side} data-empty={!all.length}>
        <div className={styles.heading}>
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
        {rows.length ? (
          <div className={styles.list}>
            <Wires nodes={rows} upstream={upstream} active={active?.startsWith(side) ? detail?.id : undefined} />
            {rows.map(node => {
              const key = `${side}:${node.id}`;
              const Icon = node.role ? NODE_ROLES[node.role].icon : node.id === "traffic" ? Users : icons[node.protocol];
              const topics = node.topics;
              return (
                <button key={node.id} type="button" className={styles.row}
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
          <span className={styles.none}>{upstream ? "No inputs yet" : "No outputs yet"}</span>
        )}
      </div>
    );
  }

  return (
    <section aria-label="Service connections" className={styles.diagram}>
      <div className="flex items-center gap-2 px-3 pt-3">
        <Network aria-hidden="true" className="size-4 text-fg-muted" />
        <h3 className="text-sm font-semibold">Connections</h3>
        {!!count && <span className="ml-auto text-xs tabular-nums text-fg-subtle">{nodes.upstream.length} in · {nodes.downstream.length} out</span>}
      </div>
      {count ? (
        <>
          <div className={styles.flow}>
            {column("upstream")}
            <FocalNode service={service} />
            {column("downstream")}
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
