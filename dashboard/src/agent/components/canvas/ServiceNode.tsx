"use client";

import { memo } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import { TriangleAlert } from "lucide-react";
import type { Service } from "@/agent/lib/dokploy";
import type { ReferenceWarning } from "@/agent/lib/service-references";
import { resolveServiceDisplay, serviceAccent, serviceSubtitle } from "@/agent/lib/service-meta";
import { serviceNotesSubtitle } from "@/agent/lib/service-notes";
import { resolveServiceIcon } from "@/agent/lib/service-icon";
import { ServiceIcon } from "@/agent/components/ServiceIcon";
import { PendingChangesBanner } from "@/agent/components/service/PendingChangesBanner";

export interface ServiceNodeData extends Record<string, unknown> {
  service: Service;
  /** Exact catalog logo match, or null to use the local badge. */
  logo: string | null;
  referenceWarnings: ReferenceWarning[];
  onSelect: (service: Service) => void;
}

function ServiceNodeBase({ data, selected }: NodeProps & { data: ServiceNodeData }) {
  const { service, logo, referenceWarnings = [] } = data;
  const accent = serviceAccent(service);
  const status = resolveServiceDisplay(service.status, service.runtime, service);
  const warningLabel = referenceWarnings.length > 0
    ? `${referenceWarnings.length} broken ref${referenceWarnings.length === 1 ? "" : "s"}`
    : null;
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
            title={notesSubtitle ? service.description ?? undefined : undefined}
            className="truncate text-[11px] text-[var(--color-fg-muted)]"
          >
            {notesSubtitle || serviceSubtitle(service)}
          </div>
          <div className="truncate text-[10px] text-[var(--color-fg-subtle)]">
            {service.projectName} / {service.environmentName}
          </div>
        </div>
        {status.attention ? (
          // Engine truth demands attention — a visible text badge, not just a
          // colored dot (WCAG: never color alone for state).
          <span
            className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
            style={{ backgroundColor: status.soft, color: status.color }}
            title={status.detail ?? status.label}
          >
            {status.label}
          </span>
        ) : (
          <span
            className={`size-2 shrink-0 rounded-full ${status.pulse ? "animate-pulse" : ""}`}
            style={{ backgroundColor: status.color }}
            title={status.label}
          />
        )}
      </div>
      {warningLabel && (
        <span
          className="mt-1 flex w-fit items-center gap-1 rounded-md bg-[var(--color-warn-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--color-warn)]"
          title={referenceWarnings.map((ref) => `${ref.serviceName}.${ref.variable}: ${ref.reason === "missing" ? "service not found" : "multiple services match"} in this project/environment`).join("\n")}
        >
          <TriangleAlert className="size-3" aria-hidden="true" />
          {warningLabel}
        </span>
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
