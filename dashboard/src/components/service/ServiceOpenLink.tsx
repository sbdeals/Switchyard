import { ArrowRight, ExternalLink, Globe } from "lucide-react";
import { StatusBadge } from "@/components/StatusBadge";
import type { AppDomain, Application, ComposeService, Service } from "@/lib/dokploy";
import { getServicePublicUrls, publicDomainUrl, serviceRoleLabel } from "@/lib/service-public-url";
import { cn } from "@/lib/utils";

const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand";

export function ServiceOpenLink({ service, compact = false }: { service: Service; compact?: boolean }) {
  const [url] = getServicePublicUrls(service);
  if (!url) return null;
  const label = `Open ${serviceRoleLabel(service)}`;
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={compact ? label : undefined}
      title={`${label} in a new tab · ${url}`}
      className={cn(
        "inline-flex shrink-0 items-center justify-center gap-2 transition-colors", focus,
        compact
          ? "rounded-md p-1 text-brand hover:bg-brand-soft max-lg:min-w-10"
          : "rounded-lg bg-brand-strong px-3 py-2 text-sm font-medium text-white hover:bg-brand-deep",
      )}
    >
      {!compact && label}
      <ExternalLink aria-hidden="true" className="size-4" />
    </a>
  );
}

export function PublicUrlBar({ service, onAddDomain }: {
  service: Application | ComposeService;
  onAddDomain: () => void;
}) {
  const [primary, ...others] = getServicePublicUrls(service);
  const status = <StatusBadge status={service.status} runtime={service.runtime} service={service} />;
  const card = "rounded-xl border border-border bg-surface p-3";
  const label = <span className="text-xs font-medium text-fg-muted">{primary && new URL(primary).hostname.endsWith(".localhost") ? "Local URL" : "Public URL"}</span>;

  if (!primary) {
    return (
      <button
        type="button"
        onClick={onAddDomain}
        className={cn(
          card, focus, "flex w-full flex-wrap items-center justify-between gap-2 text-left transition",
          "hover:border-border-strong hover:bg-surface-hover hover:shadow-[var(--lift-shadow)] motion-safe:hover:-translate-y-px",
        )}
      >
        <span className="flex flex-col gap-1">
          {label}
          <span className="inline-flex items-center gap-2 text-sm font-medium text-brand">
            Add domain / Expose URL <ArrowRight aria-hidden="true" className="size-4" />
          </span>
        </span>
        {status}
      </button>
    );
  }

  return (
    <div className={card}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 basis-44 space-y-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">{label}{status}</div>
          <a href={primary} target="_blank" rel="noopener noreferrer" title={primary}
            className={cn("flex w-fit max-w-full items-center gap-2 text-sm font-medium text-fg hover:underline", focus)}>
            <Globe aria-hidden="true" className="size-4 shrink-0 text-fg-subtle" />
            <span className="truncate">{primary.replace(/^https?:\/\//, "").replace(/\/$/, "")}</span>
          </a>
        </div>
        <ServiceOpenLink service={service} />
      </div>
      {others.length > 0 && (
        <details className="mt-2 space-y-2 text-xs">
          <summary className={cn("w-fit cursor-pointer text-fg-muted hover:text-fg", focus)}>
            {others.length} more {others.length === 1 ? "URL" : "URLs"}
          </summary>
          {others.map((url) => (
            <a key={url} href={url} target="_blank" rel="noopener noreferrer"
              className={cn("flex w-fit max-w-full items-center gap-2 text-brand hover:underline", focus)}>
              <span className="break-all">{url}</span>
              <ExternalLink aria-hidden="true" className="size-3 shrink-0" />
            </a>
          ))}
        </details>
      )}
    </div>
  );
}

/** Networking keeps invalid entries visible for repair, without linking them. */
export function ServiceDomainLink({ domain, className }: { domain: AppDomain; className?: string }) {
  const href = publicDomainUrl(domain);
  const row = cn("flex min-w-0 flex-1 items-center gap-2 text-sm", className);
  const content = (
    <>
      <Globe aria-hidden="true" className="size-3.5 shrink-0 text-brand" />
      <span className="min-w-0 truncate">{href ? new URL(href).host : domain.host}{href && domain.path !== "/" && domain.path}</span>
      {domain.serviceName && (
        <span className="ml-auto max-w-24 truncate text-xs text-fg-subtle" title={domain.serviceName}>→ {domain.serviceName}</span>
      )}
      {domain.port && <span className="text-xs text-fg-subtle">:{domain.port}</span>}
    </>
  );
  if (!href) return <span className={row}>{content}</span>;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={cn(row, focus, "hover:underline")}>
      {content}
      <ExternalLink aria-hidden="true" className="size-3 shrink-0 text-fg-subtle" />
    </a>
  );
}
