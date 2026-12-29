"use client";

import { useState } from "react";
import { motion } from "framer-motion";
import { Rocket, Play, ChevronRight } from "lucide-react";
import type { Service } from "@/agent/lib/dokploy";
import { lifecycleAction, appLifecycleAction, composeLifecycleAction } from "@/agent/lib/client-actions";
import { resolveServiceAction, serviceAccent, serviceSubtitle } from "@/agent/lib/service-meta";
import { resolveServiceLogo, useTemplateLogos } from "@/agent/lib/service-logo";
import { ServiceLogo } from "@/agent/components/canvas/ServiceNode";
import { StatusBadge } from "@/agent/components/StatusBadge";
import { PendingChangesBanner } from "@/agent/components/service/PendingChangesBanner";
import { useWork } from "@/agent/components/use-work";

/**
 * Compact card: identity + status at a glance, click to open the drawer where
 * all config, lifecycle, logs and metrics live. Deploy or Start shows inline
 * when the service isn't running yet.
 */
export function ServiceCard({
  service,
  onOpen,
  selected = false,
  onToggleSelection,
  selectionDisabled,
}: {
  service: Service;
  onOpen?: () => void;
  selected?: boolean;
  onToggleSelection?: (shift: boolean) => void;
  selectionDisabled?: boolean;
}) {
  const accent = serviceAccent(service);
  const action = resolveServiceAction(service.status, service.runtime, service);
  const logos = useTemplateLogos();
  const [pending, start] = useWork({ place: service.name });
  const [error, setError] = useState<string | null>(null);

  const deploy = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!action) return;
    setError(null);
    start(async () => {
      const res =
        service.kind === "database"
          ? await lifecycleAction(service.engine, service.id, action)
          : service.kind === "compose"
            ? await composeLifecycleAction(service.id, action)
            : await appLifecycleAction(service.id, action);
      if (!res.ok) setError(res.error);
    });
  };

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.97 }}
      transition={{ type: "spring", stiffness: 320, damping: 28 }}
      className="group relative overflow-hidden rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] p-4 transition-colors hover:bg-[var(--color-surface-hover)]"
      style={selected ? { borderColor: "var(--color-brand)" } : undefined}
    >
      <span
        className="absolute inset-x-0 top-0 h-px opacity-60"
        style={{ background: `linear-gradient(90deg, transparent, ${accent}, transparent)` }}
      />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {onToggleSelection && (
          <input
            type="checkbox"
            aria-label={`Select ${service.name}`}
            checked={selected}
            disabled={selectionDisabled}
            onChange={() => { /* Selection uses click so Shift is available, including keyboard clicks. */ }}
            onClick={(e) => {
              e.stopPropagation();
              onToggleSelection(e.shiftKey);
            }}
            className="relative z-10 size-4 shrink-0 cursor-pointer accent-[var(--color-brand)] disabled:cursor-default"
          />
        )}
        <ServiceLogo
          service={service}
          logo={resolveServiceLogo(service, logos)}
          accent={accent}
          size="size-10"
        />
        {/* A long status goes below the name instead of squeezing it. */}
        <div className="min-w-36 flex-1">
          {/* Stretched button: the whole card is the click/keyboard target,
              while Deploy below stays independently operable (z-10). */}
          <button
            type="button"
            onClick={onOpen}
            className="block w-full cursor-pointer truncate text-left font-medium leading-tight after:absolute after:inset-0 after:cursor-pointer after:content-['']"
          >
            {service.name}
            <span className="sr-only">, open service details</span>
          </button>
          <div className="truncate text-xs text-[var(--color-fg-muted)]">
            {serviceSubtitle(service)}
          </div>
        </div>
        <StatusBadge status={service.status} runtime={service.runtime} service={service} />
      </div>

      <div className="mt-3 flex items-center justify-between gap-2">
        <span className="truncate text-xs text-[var(--color-fg-subtle)]">
          {service.projectName} / {service.environmentName}
        </span>
        {action === "deploy" || action === "start" ? (
          <button
            type="button"
            onClick={deploy}
            disabled={pending}
            className="relative z-10 inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[var(--color-brand-strong)] px-2.5 py-1 text-xs font-medium text-white hover:bg-[var(--color-brand-deep)] disabled:opacity-40 max-lg:min-h-10"
          >
            {action === "start" ? <Play className="size-3.5" /> : <Rocket className="size-3.5" />}
            {action === "start" ? "Start" : "Deploy"}
          </button>
        ) : (
          <ChevronRight className="size-4 shrink-0 text-[var(--color-fg-subtle)] transition-transform group-hover:translate-x-0.5" />
        )}
      </div>

      <PendingChangesBanner service={service} compact className="mt-3" />

      {error && (
        <p role="alert" className="mt-2 text-xs text-[var(--color-danger)]">
          {error}
        </p>
      )}
    </motion.div>
  );
}
