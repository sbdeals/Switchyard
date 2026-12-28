"use client";

/**
 * Shared building blocks for the service drawer tabs. Databases, applications
 * and compose stacks render the same buttons, fields, lifecycle controls and
 * danger zone — parameterized only by which server action they call.
 */

import {
  Children,
  cloneElement,
  isValidElement,
  useId,
  useState,
} from "react";
import {
  Rocket,
  Play,
  Square,
  RefreshCw,
  Trash2,
  Copy,
  Check,
  Loader2,
  Globe,
  ExternalLink,
  Network,
  Sparkles,
} from "lucide-react";
import type { Action, AppDomain, Service, ServiceRuntime, ServiceStatus } from "@/agent/lib/dokploy";
import type { ActionResult } from "@/agent/lib/client-actions";
import { appLifecycleAction, composeLifecycleAction, lifecycleAction } from "@/agent/lib/client-actions";
import { whatGoes } from "@/agent/components/what-goes";
import { FOR_CUSTOMERS, reachOf, reachWords } from "@/agent/lib/who-opens";
import { DeleteConfirmDialog } from "@/agent/components/DeleteConfirmDialog";
import { copyText } from "@/agent/components/shell/copy";
import { serviceDeleteImpact } from "@/agent/lib/delete-impact";
import { StatusBadge } from "@/agent/components/StatusBadge";
import { useWork } from "@/agent/components/use-work";
import { isServiceTransitioning, resolveServiceAction, resolveServiceState, type ServiceStatusContext } from "@/agent/lib/service-meta";
import { appUrl } from "@/agent/lib/app-url";
import { cn } from "@/agent/lib/utils";
import { preferredPublicDomain } from "@/agent/lib/domain-https";

export const inputCls =
  "min-w-0 w-full rounded-lg border border-[var(--color-border-control)] bg-[var(--color-surface)] px-3 py-2 text-sm text-[var(--color-fg)] outline-none placeholder:text-[var(--color-fg-subtle)] focus:border-[var(--color-brand)] focus-visible:ring-2 focus-visible:ring-[var(--color-brand)]/50";

// --- hooks --------------------------------------------------------------------

/** Run lifecycle actions with shared pending/error handling. */
export function useLifecycle(runAction: (action: Action) => Promise<ActionResult>) {
  const [pending, start] = useWork();
  const [error, setError] = useState<string | null>(null);
  const run = (action: Action, after?: () => void) => {
    setError(null);
    start(async () => {
      const res = await runAction(action);
      if (!res.ok) setError(res.error);
      else after?.();
    });
  };
  return { pending, error, run };
}

/** A "Saved" indicator that shows briefly after a successful save. */
export function useSavedFlash(ms = 1800) {
  const [saved, setSaved] = useState(false);
  const flash = () => {
    setSaved(true);
    setTimeout(() => setSaved(false), ms);
  };
  return [saved, flash] as const;
}

/** Gives every field that still has its value from `before` the one from `after`. */
function follow<T extends object>(values: T, before: T, after: T): T {
  const next = { ...values };
  for (const field of Object.keys(after) as (keyof T)[]) {
    if (values[field] === before[field]) next[field] = after[field];
  }
  return next;
}

/**
 * What a form shows, and what of it is stored. A field that nobody changed here follows the page:
 * right after saving, the page still has the old values, and others can change them too.
 */
export function useFormValues<T extends { [K in keyof T]: string | boolean }>(page: T) {
  const [state, setState] = useState({ page, stored: page, values: page });
  let form = state;
  if ((Object.keys(page) as (keyof T)[]).some((field) => page[field] !== form.page[field])) {
    form = { page, stored: page, values: follow(form.values, form.stored, page) };
    setState(form);
  }
  const { stored, values } = form;
  return {
    stored,
    values,
    edit: (changes: Partial<T>) => setState((now) => ({ ...now, values: { ...now.values, ...changes } })),
    /** After saving. What somebody typed in the meantime stays. */
    keep: (saved: T) => setState((now) => ({ ...now, stored: saved, values: follow(now.values, values, saved) })),
  };
}

// --- primitives ---------------------------------------------------------------

export function Btn({
  children,
  onClick,
  disabled,
  primary,
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  primary?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium transition-colors disabled:opacity-40",
        primary
          ? "bg-[var(--color-brand-strong)] text-white hover:bg-[var(--color-brand-deep)]"
          : "border border-[var(--color-border-strong)] text-[var(--color-fg-muted)] hover:bg-[var(--color-surface)] hover:text-[var(--color-fg)]"
      )}
    >
      {children}
    </button>
  );
}

/**
 * Secondary "Generate URL" button: attaches a random routable host to a service
 * with no typing. Kept beside the custom-host form in both the application and
 * compose Domains sections. Real button + explicit focus ring + icon & text
 * (never color-only), so it stays keyboard- and screen-reader-accessible.
 */
export function GenerateUrlBtn({
  pending,
  disabled,
  onClick,
}: {
  pending: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={pending || disabled}
      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface)] px-3 py-2 text-xs font-semibold text-[var(--color-fg)] transition-colors hover:bg-[var(--color-surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-brand)] disabled:opacity-40"
    >
      {pending ? <Loader2 className="size-4 animate-spin" /> : <Sparkles className="size-4" />}
      Generate URL
    </button>
  );
}

/**
 * Wire the Field label to the first native form control among `children`
 * (searching two levels deep, so wrappers like `<div className="relative">`
 * around an input still work). Controls without an id get `generated`.
 */
function labelTarget(
  children: React.ReactNode,
  generated: string
): { nodes: React.ReactNode; id?: string } {
  let found: string | undefined;
  const visit = (node: React.ReactNode, depth: number): React.ReactNode => {
    if (found !== undefined || !isValidElement(node)) return node;
    if (node.type === "input" || node.type === "select" || node.type === "textarea") {
      const props = node.props as { id?: string };
      found = props.id ?? generated;
      return props.id ? node : cloneElement(node as React.ReactElement<{ id?: string }>, { id: generated });
    }
    if (depth >= 2) return node;
    const props = node.props as { children?: React.ReactNode };
    if (props.children == null) return node;
    const nested = Children.map(props.children, (child) => visit(child, depth + 1));
    return cloneElement(node as React.ReactElement<{ children?: React.ReactNode }>, {}, nested);
  };
  const nodes = Children.map(children, (child) => visit(child, 0));
  return { nodes, id: found };
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  const generated = useId();
  const { nodes, id } = labelTarget(children, generated);
  return (
    <div className="min-w-0">
      <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
        <label htmlFor={id} className="text-xs font-medium text-[var(--color-fg-muted)]">
          {label}
        </label>
        {hint && <span className="text-[10px] text-[var(--color-fg-subtle)]">{hint}</span>}
      </div>
      {nodes}
    </div>
  );
}

export function Info({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3">
      <div className="text-xs text-[var(--color-fg-subtle)]">{label}</div>
      <div className={cn("mt-0.5 truncate text-sm", mono && "font-mono text-xs")} title={value}>
        {value}
      </div>
    </div>
  );
}

/** Copy-to-clipboard icon button with a brief confirmation state. */
export function CopyButton({ text, label = "Copy to clipboard" }: { text: string; label?: string }) {
  const [copied, flash] = useSavedFlash(1200);
  return (
    <button
      type="button"
      onClick={() => {
        void copyText(text).then(flash, () => {});
      }}
      aria-label={label}
      title={label}
      className="flex shrink-0 items-center justify-center rounded-md p-1 text-[var(--color-fg-subtle)] hover:text-[var(--color-fg)]"
    >
      {copied ? <Check className="size-3.5 text-[var(--color-ok)]" /> : <Copy className="size-3.5" />}
      <span aria-live="polite" className="sr-only">
        {copied ? "Copied" : ""}
      </span>
    </button>
  );
}

/** Small trailing "remove" icon button for config-list rows. */
export function RemoveBtn({
  onClick,
  pending,
  label = "Remove",
}: {
  onClick: () => void;
  pending: boolean;
  /** Name the item, e.g. "Remove redirect ^/old" — lists of bare "Remove"s are indistinguishable to screen readers. */
  label?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={pending}
      aria-label={label}
      className="flex shrink-0 items-center justify-center rounded-md p-1 text-[var(--color-fg-subtle)] hover:text-[var(--color-danger)] disabled:opacity-40"
    >
      {pending ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
    </button>
  );
}

// --- networking blocks ----------------------------------------------------------

/**
 * Overview header: prefer usable HTTPS, then HTTP, with the health badge. Shared by
 * applications and compose (both carry `domains`).
 */
export function PublicUrlBar({
  domains,
  status,
  runtime,
  service,
}: {
  domains: AppDomain[];
  status: ServiceStatus;
  runtime?: ServiceRuntime;
  service?: ServiceStatusContext;
}) {
  const primary = preferredPublicDomain(domains);
  const url = primary ? appUrl(primary) : null;
  const reach = primary && reachOf(primary.host);
  return (
    <div className="flex items-start justify-between gap-3 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-3.5">
      <div className="min-w-0">
        <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-[var(--color-fg-subtle)]">
          Address
        </div>
        {url && primary && reach ? (
          <>
            <span className="flex max-w-full items-center gap-1">
              <a
                href={url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex min-w-0 items-center gap-1.5 text-sm font-medium text-[var(--color-brand)] hover:underline"
              >
                <Globe className="size-3.5 shrink-0" />
                <span className="truncate">{primary.host}</span>
                <ExternalLink className="size-3 shrink-0" />
              </a>
              <CopyButton text={url} label="Copy the address" />
            </span>
            <p className="mt-1 text-xs leading-relaxed text-[var(--color-fg-muted)]">
              {reachWords[reach]}{" "}
              {reach !== "internet" && <a href={FOR_CUSTOMERS} target="_blank" rel="noreferrer" className="text-[var(--color-brand)] underline underline-offset-[3px]">How your customers can</a>}
            </p>
          </>
        ) : (
          <p className="text-xs text-[var(--color-fg-subtle)]">
            No address yet. Give it one under Networking.
          </p>
        )}
      </div>
      <div className="shrink-0">
        <StatusBadge status={status} runtime={runtime} service={service} />
      </div>
    </div>
  );
}

/**
 * Private networking: the service's internal DNS name (its `appName`). Other
 * services on the overlay network reach it at this hostname — the analog of
 * Railway's `*.railway.internal`.
 */
export function PrivateNetwork({ host }: { host: string }) {
  return (
    <Field label="Private networking" hint="internal DNS">
      <div className="flex items-center gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-code-bg)] p-2.5">
        <Network className="size-3.5 shrink-0 text-[var(--color-fg-subtle)]" />
        <code className="flex-1 truncate font-mono text-[11px] text-[var(--color-fg-muted)]">
          {host}
        </code>
        <CopyButton text={host} />
      </div>
      <p className="mt-1 text-[10px] text-[var(--color-fg-subtle)]">
        The other apps of its project reach it under this name.
      </p>
    </Field>
  );
}

// --- composed blocks ------------------------------------------------------------

/** Deploy / Start / Stop / Redeploy buttons driven by the service status. */
export function LifecycleButtons({
  status,
  runtime,
  service,
  pending,
  error,
  run,
  deployControl,
}: {
  status: ServiceStatus;
  runtime?: ServiceRuntime;
  service?: ServiceStatusContext;
  pending: boolean;
  error: string | null;
  run: (action: Action) => void;
  deployControl?: React.ReactNode;
}) {
  const action = resolveServiceAction(status, runtime, service);
  return (
    <>
      <div className="flex flex-wrap gap-2">
        {action === "deploy" ? (
          deployControl ?? <Btn onClick={() => run("deploy")} disabled={pending} primary>
            <Rocket className="size-3.5" /> Deploy
          </Btn>
        ) : action === "stop" ? (
          <Btn onClick={() => run("stop")} disabled={pending}>
            <Square className="size-3.5" /> Stop
          </Btn>
        ) : action === "start" ? (
          <Btn onClick={() => run("start")} disabled={pending}>
            <Play className="size-3.5" /> Start
          </Btn>
        ) : null}
        {action !== "deploy" && (
          deployControl ?? <Btn onClick={() => run("deploy")} disabled={pending || !action}>
            <RefreshCw className="size-3.5" /> Redeploy
          </Btn>
        )}
      </div>
      {error && (
        <p role="alert" className="text-xs text-[var(--color-danger)]">
          {error}
        </p>
      )}
    </>
  );
}

/** Right-aligned save button with inline error / saved feedback. */
export function SaveRow({
  saving,
  saved,
  error,
  disabled,
  onSave,
  label = "Save changes",
}: {
  saving: boolean;
  saved: boolean;
  error: string | null;
  disabled?: boolean;
  onSave: () => void;
  label?: string;
}) {
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {error && (
        <span role="alert" className="text-xs text-[var(--color-danger)]">
          {error}
        </span>
      )}
      {saved && (
        <span role="status" className="flex items-center gap-1 text-xs text-[var(--color-ok)]">
          <Check className="size-3.5" /> Saved
        </span>
      )}
      <button
        type="button"
        onClick={onSave}
        disabled={saving || disabled}
        className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--color-brand-strong)] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[var(--color-brand-deep)] disabled:opacity-40"
      >
        {saving && <Loader2 className="size-4 animate-spin" />}
        {label}
      </button>
    </div>
  );
}

/** Delete block with confirmation; `message` names what gets removed. */
export function DangerZone({
  service,
  message,
  onDeleted,
}: {
  service: Service;
  message: string;
  onDeleted: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const ask = async () => {
    setOpen(true);
    setSaved(null);
    setSaved((await whatGoes([service.id]))[service.id] ?? "");
  };
  const remove = () => {
    if (service.kind === "application") return appLifecycleAction(service.id, "remove");
    if (service.kind === "compose") return composeLifecycleAction(service.id, "remove");
    return lifecycleAction(service.engine, service.id, "remove");
  };
  return (
    <div className="rounded-xl border border-[var(--color-danger)]/40 bg-[var(--color-danger-soft)] p-4">
      <h3 className="text-sm font-semibold text-[var(--color-danger)]">Danger zone</h3>
      <p className="mt-1 text-xs text-[var(--color-fg-muted)]">
        {message} This cannot be undone.
      </p>
      <button
        type="button"
        onClick={() => void ask()}
        disabled={isServiceTransitioning(service.status, service.runtime, service)}
        className="mt-3 inline-flex max-w-full items-center gap-1.5 rounded-lg border border-[var(--color-danger)]/50 px-3 py-2 text-xs font-medium text-[var(--color-danger)] [overflow-wrap:anywhere] hover:bg-[var(--color-danger-soft)] disabled:opacity-50"
      >
        <Trash2 className="size-3.5" /> Delete {service.name}
      </button>
      {service.kind !== "database" && resolveServiceState(service.status, service.runtime, service) === "deploying" && (
        <p className="mt-2 text-xs text-[var(--color-fg-muted)]">
          You can delete it after the deployment. If the build hangs, stop it in Dokploy: open this service there, then Deployments, then Kill Build.
        </p>
      )}
      {open && (
        <DeleteConfirmDialog
          name={service.name}
          resource="service"
          impact={[...serviceDeleteImpact(service), ...(saved ? [saved] : [])]}
          looking={saved === null}
          onConfirm={remove}
          onClose={() => setOpen(false)}
          onDeleted={onDeleted}
        />
      )}
    </div>
  );
}
