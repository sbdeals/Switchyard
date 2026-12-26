"use client";

import { memo } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import { TriangleAlert } from "lucide-react";
import type { Service } from "@/lib/dokploy";
import { NODE_ROLES, resolveNodeRole, type CanvasNodeRole } from "@/lib/canvas-node-roles";
import { HEALTH_META, type NodeAlert } from "@/lib/canvas-flow-display";
import { resolveServiceDisplay, serviceAccent, serviceSubtitle } from "@/lib/service-meta";
import { parseServiceDescription, serviceNotesSubtitle } from "@/lib/service-notes";
import { resolveServiceIcon } from "@/lib/service-icon";
import { ServiceIcon } from "@/components/ServiceIcon";
import { PendingChangesBanner } from "@/components/service/PendingChangesBanner";

export interface ServiceNodeData extends Record<string, unknown> {
  service: Service;
  /** Exact catalog logo match, or null to use the local badge. */
  logo: string | null;
  role: CanvasNodeRole;
  alerts: NodeAlert[];
  onSelect: (service: Service) => void;
}

function ServiceNodeBase({ data, selected }: NodeProps & { data: ServiceNodeData }) {
  const { service, logo, alerts = [] } = data;
  const accent = serviceAccent(service);
  const status = resolveServiceDisplay(service.status, service.runtime, service);
  const role = NODE_ROLES[data.role ?? resolveNodeRole(service)];
  const notesSubtitle = serviceNotesSubtitle(service.description);

  // React Flow's nokey class lets Shift-click select a node; Shift-drag on the
  // surrounding canvas still starts the selection rectangle.
  return (
    <div
      className="nokey w-60 cursor-pointer rounded-xl border bg-[var(--color-surface)] p-3 transition-colors hover:bg-[var(--color-surface-hover)]"
      style={{
        borderColor: selected ? accent : "var(--color-border-strong)",
        boxShadow: selected ? `0 0 0 1px ${accent}, 0 8px 30px -12px color-mix(in srgb, ${accent} 50%, transparent)` : undefined,
      }}
    >
      <Handle type="target" position={Position.Left} style={{ background: accent, border: "none" }} />
      <Handle type="source" position={Position.Right} style={{ background: accent, border: "none" }} />

      <div className="flex items-center gap-2.5">
        <ServiceLogo service={service} logo={logo} accent={accent} />
        <div className="min-w-0 flex-1">
          {(service.pendingChanges?.count ?? 0) > 0 ? (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                data.onSelect(service);
              }}
              className="nodrag nopan block max-w-full truncate rounded-sm text-left text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand)]"
            >
              {service.name}<span className="sr-only">, open service details</span>
            </button>
          ) : <div className="truncate text-sm font-medium">{service.name}</div>}
          <div
            title={notesSubtitle ? parseServiceDescription(service.description).notes : undefined}
            className="truncate text-[11px] text-[var(--color-fg-muted)]"
          >
            {notesSubtitle || serviceSubtitle(service)}
          </div>
          <div className="truncate text-[10px] text-[var(--color-fg-subtle)]">
            {service.projectName} / {service.environmentName}
          </div>
        </div>
      </div>
      <div className="mt-2 flex items-center justify-between gap-1 text-[10px] font-medium">
        <span
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5"
          style={{ color: role.accent, backgroundColor: role.soft }}
          title={role.description}
        >
          <role.icon aria-hidden="true" className="size-3" />
          {role.label}
        </span>
        <span
          className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5"
          style={{ color: status.color, backgroundColor: status.soft }}
          title={status.detail ?? status.label}
        >
          <span aria-hidden="true" className={`size-1.5 rounded-full bg-current ${status.pulse ? "motion-safe:animate-pulse" : ""}`} />
          {status.label}
        </span>
      </div>
      {alerts.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1 text-[10px] font-medium">
          {alerts.map(({ label, detail, health }) => (
            <span
              key={label}
              title={detail}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5"
              style={{ color: HEALTH_META[health].color, backgroundColor: HEALTH_META[health].soft }}
            >
              <TriangleAlert className="size-3" aria-hidden="true" />
              {label}
            </span>
          ))}
        </div>
      )}
      <PendingChangesBanner service={service} compact className="mt-2" />
    </div>
  );
}

/** Shared catalog-first service identity, with local SVG and generic fallbacks. */
export function ServiceLogo({
  service,
  logo,
  accent,
  size = "size-9",
  rounded = "rounded-lg",
}: {
  service: Service;
  logo: string | null;
  accent: string;
  size?: string;
  rounded?: string;
}) {
  return (
    <ServiceIcon
      icon={resolveServiceIcon(service)}
      logo={logo}
      logoLabel={service.name}
      accent={accent}
      size={size}
      rounded={rounded}
    />
  );
}

export const ServiceNode = memo(ServiceNodeBase);
