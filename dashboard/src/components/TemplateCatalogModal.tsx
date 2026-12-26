import { useState, useTransition } from "react";
import { unstable_rethrow } from "next/navigation";
import { AlertCircle, Box, ChevronDown, Database, KeyRound, LayoutTemplate, Loader2, Search, ShieldCheck, Workflow, X } from "lucide-react";
import { useDialogFocus } from "@/components/use-focus-trap";
import { OTHER_PAGE_MESSAGE } from "@/lib/action-call";
import { listTemplatesAction, quickDeployCuratedTemplateAction, quickDeployTemplateAction } from "@/lib/client-actions";
import type { DokployTemplate } from "@/lib/dokploy";
import {
  TEMPLATE_CATEGORIES, filterCuratedTemplates, type CuratedTemplate, type TemplateCategory,
} from "@/lib/switchyard-templates";
import { nextTabIndex } from "@/lib/tab-navigation";

const sources = [
  { id: "switchyard", label: "Switchyard Templates" },
  { id: "community", label: "Community (Dokploy)" },
] as const;
type Source = typeof sources[number]["id"];
const categories = [{ id: "all", label: "All" }, ...TEMPLATE_CATEGORIES] as const;
const focus = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-brand)]";

/** A network failure can leave the deployment outcome unknown. Preserve Next redirects. */
export async function requestDeployment<T>(request: () => Promise<T>, fallback: string) {
  try {
    return await request();
  } catch (cause) {
    unstable_rethrow(cause);
    const error = cause instanceof Error && cause.message === OTHER_PAGE_MESSAGE ? OTHER_PAGE_MESSAGE : fallback;
    return { ok: false as const, error };
  }
}

/** Keep Dokploy results across modal visits. Opening Switchyard never waits on Dokploy. */
export function useTemplateCatalog() {
  const [source, setSource] = useState<Source | null>(null);
  const [templates, setTemplates] = useState<DokployTemplate[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [, startTransition] = useTransition();

  function reload() {
    if (loading) return;
    setLoading(true);
    setError(null);
    startTransition(async () => {
      const result = await requestDeployment(listTemplatesAction, "Could not load community templates. Check your connection and try again.");
      if (result.ok) setTemplates(result.templates);
      else setError(result.error);
      setLoading(false);
    });
  }

  function select(next: Source | null) {
    setSource(next);
    if (next === "community" && !templates) reload();
  }

  function deploy(id: string, environmentId?: string) {
    const action = source === "switchyard" ? quickDeployCuratedTemplateAction : quickDeployTemplateAction;
    return action(id, environmentId);
  }

  return { source, select, templates, loading, error, reload, deploy };
}

type Catalog = ReturnType<typeof useTemplateCatalog>;

type CatalogProps = {
  id: string;
  catalog: Catalog;
  environments: { id: string; label: string }[];
  target?: string;
  onTargetChange: (id: string) => void;
  missingEnvironment: boolean;
  error: string | null;
  busy: string | null;
  onDeploy: (id: string) => void;
  onBlueprint?: () => void;
  onClose: () => void;
};

export function TemplateCatalogModal({
  id, catalog, environments, target, onTargetChange, missingEnvironment, error, busy, onDeploy, onBlueprint, onClose,
}: CatalogProps) {
  const close = () => { if (busy === null) onClose(); };
  const dialogRef = useDialogFocus<HTMLDivElement>(close);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<TemplateCategory | "all">("all");
  const curated = catalog.source === "switchyard";
  const matches = filterCuratedTemplates(query);
  const filtered = category === "all" ? matches : matches.filter((t) => t.category === category);

  function deployButton(template: CuratedTemplate | DokployTemplate) {
    const deploying = busy === `tpl:${catalog.source}:${template.id}`;
    return (
      <button
        type="button"
        onClick={() => onDeploy(template.id)}
        disabled={missingEnvironment || busy !== null}
        aria-label={`${deploying ? "Deploying" : "Deploy"} ${template.name}`}
        className={`inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-[var(--color-brand-strong)] px-4 py-2 text-xs font-semibold text-white hover:bg-[var(--color-brand-deep)] disabled:opacity-50 ${focus}`}
      >
        {deploying && <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />}
        {deploying ? <span role="status">Deploying…</span> : "Deploy"}
      </button>
    );
  }

  return (
    <div className="fixed inset-0 z-[60] grid place-items-center p-2 sm:p-4">
      <div className="absolute inset-0 bg-black/60" aria-hidden="true" onClick={close} />
      <div
        ref={dialogRef}
        id={id}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        className="relative flex h-[min(52rem,calc(100dvh-2rem))] w-[min(60rem,94vw)] flex-col overflow-y-auto overscroll-contain rounded-2xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] shadow-2xl"
      >
        <header className="flex flex-wrap items-center gap-3 px-4 pt-4 sm:px-6 sm:pt-5">
          <span className="rounded-lg bg-[var(--color-violet-soft)] p-2 text-[var(--color-violet)]">
            <LayoutTemplate className="size-5" aria-hidden="true" />
          </span>
          <h2 id={`${id}-title`} className="mr-auto text-base font-semibold">App catalog</h2>
          {(!missingEnvironment || environments.length > 0) && (
            <div className="flex min-w-0 items-center gap-2 text-xs text-[var(--color-fg-muted)] max-sm:order-last max-sm:w-full sm:max-w-[55%]">
              <span className="shrink-0">Deploy to</span>
              {environments.length ? (
                <select
                  aria-label="Target project and environment"
                  value={target ?? ""}
                  onChange={(event) => onTargetChange(event.target.value)}
                  disabled={busy !== null}
                  className={`min-w-0 rounded-lg border border-[var(--color-border-control)] bg-[var(--color-surface)] px-2 py-1.5 text-[var(--color-fg)] max-sm:flex-1 ${focus}`}
                >
                  {!target && <option value="" disabled>Select destination</option>}
                  {environments.map((env) => <option key={env.id} value={env.id}>{env.label}</option>)}
                </select>
              ) : "a new project with a default environment"}
            </div>
          )}
          <button type="button" aria-label="Close app catalog" disabled={busy !== null} onClick={close} className={`grid place-items-center rounded-lg p-2 hover:bg-[var(--color-surface-hover)] ${focus}`}>
            <X className="size-4" aria-hidden="true" />
          </button>
        </header>

        <div className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:flex-wrap sm:items-center sm:px-6">
          <CatalogTabs id={id} label="Template source" tabs={sources} active={curated ? "switchyard" : "community"} onSelect={catalog.select} disabled={busy !== null} />
          {onBlueprint && (
            <button
              type="button" aria-haspopup="dialog" aria-label="Build with Blueprint"
              disabled={busy !== null} onClick={onBlueprint}
              className={`inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-[var(--color-brand-soft)] px-3 py-2 text-xs font-medium text-[var(--color-brand)] hover:bg-[var(--color-surface-hover)] disabled:opacity-50 ${focus}`}
            >
              <Workflow className="size-4" aria-hidden="true" /> Build with Blueprint
            </button>
          )}
          <label className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-[var(--color-border-control)] bg-[var(--color-surface)] px-3 py-2 focus-within:border-[var(--color-brand)] sm:ml-auto sm:max-w-xs">
            <Search aria-hidden="true" className="size-4 shrink-0 text-[var(--color-fg-muted)]" />
            <input
              data-autofocus
              type="search"
              disabled={busy !== null}
              aria-label="Search app catalog"
              placeholder="Search templates and services"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="min-w-0 flex-1 bg-transparent text-sm outline-none"
            />
          </label>
        </div>

        {error && (
          <div role="alert" className="mx-4 mb-3 flex items-start gap-2 rounded-lg bg-[var(--color-danger-soft)] p-3 text-sm text-[var(--color-danger)] sm:mx-6">
            <AlertCircle aria-hidden="true" className="mt-0.5 size-4 shrink-0" /> {error}
          </div>
        )}

        <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${catalog.source}`} className="flex min-h-40 flex-1 flex-col">
          {curated && (
            <div className="px-4 pb-3 sm:px-6">
              <CatalogTabs
                id={`${id}-category`}
                label="Template category"
                tabs={categories.map((tab) => ({
                  ...tab,
                  count: tab.id === "all" ? matches.length : matches.filter((t) => t.category === tab.id).length,
                }))}
                active={category}
                disabled={busy !== null}
                onSelect={setCategory}
              />
              <p className="mt-2 flex items-start gap-2 text-xs leading-5 text-[var(--color-fg-muted)]">
                <ShieldCheck aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-[var(--color-teal)]" />
                Keep initial setup private. Review and apply image security updates before use.
              </p>
            </div>
          )}
          <div
            key={`${catalog.source}:${category}`}
            id={`${id}-category-panel`}
            role={curated ? "tabpanel" : "region"}
            aria-labelledby={curated ? `${id}-category-${category}` : `${id}-community`}
            tabIndex={0}
            className={`min-h-32 flex-1 overflow-y-auto overscroll-contain border-t border-[var(--color-border-strong)] bg-[var(--color-bg)] p-4 sm:p-6 ${focus}`}
          >
            {curated ? (
              filtered.length ? (
                <div className="grid gap-4 md:grid-cols-2">
                  <span className="sr-only" role="status">{filtered.length} {filtered.length === 1 ? "template" : "templates"}</span>
                  {filtered.map((template) => (
                    <TemplateCard key={template.id} template={template} deploy={deployButton(template)} />
                  ))}
                </div>
              ) : <NoResults />
            ) : <CommunityResults catalog={catalog} query={query} deployButton={deployButton} />}
          </div>
        </div>
      </div>
    </div>
  );
}

function CatalogTabs<T extends string>({ id, label, tabs, active, onSelect, disabled }: {
  id: string;
  label: string;
  tabs: readonly { id: T; label: string; count?: number }[];
  active: T;
  disabled: boolean;
  onSelect: (id: T) => void;
}) {
  return (
    <div
      role="tablist"
      aria-label={label}
      className="flex gap-1 overflow-x-auto"
      onKeyDown={(event) => {
        if (disabled) return;
        const next = nextTabIndex(event.key, tabs.findIndex((tab) => tab.id === active), tabs.length);
        if (next === null) return;
        event.preventDefault();
        onSelect(tabs[next].id);
        event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next].focus();
      }}
    >
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          id={`${id}-${tab.id}`}
          aria-selected={active === tab.id}
          tabIndex={active === tab.id ? 0 : -1}
          aria-controls={`${id}-panel`}
          disabled={disabled}
          onClick={() => onSelect(tab.id)}
          className={`flex shrink-0 items-center justify-center gap-1.5 rounded-lg px-2.5 py-2 text-xs font-medium transition-colors ${focus} ${
            active === tab.id
              ? "bg-[var(--color-violet-soft)] text-[var(--color-violet)]"
              : "text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)]"
          }`}
        >
          {tab.label}
          {tab.count !== undefined && <span className="font-mono text-[11px]">{tab.count}</span>}
        </button>
      ))}
    </div>
  );
}

function TemplateCard({ template, deploy }: { template: CuratedTemplate; deploy: React.ReactNode }) {
  const secrets = template.envSpec.filter((spec) => spec.generator).length;
  const primary = template.primaryService;
  return (
    <article className="flex min-w-0 flex-col gap-3 rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] p-4">
      <div>
        <h3 className="text-sm font-semibold">{template.name}</h3>
        <span className="mt-2 inline-block rounded-md bg-[var(--color-teal-soft)] px-2 py-1 text-[11px] font-medium text-[var(--color-teal)]">
          Best for {template.useCase}
        </span>
      </div>
      <p className="text-xs leading-5 text-[var(--color-fg-muted)]">{template.description}</p>
      <ul aria-label="Included services" className="flex flex-wrap gap-1.5">
        {template.services.map((service) => {
          const Icon = service.isDatabase ? Database : Box;
          return (
            <li
              key={service.name}
              title={service.role}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] ${service.isDatabase
                ? "bg-[var(--color-info-soft)] text-[var(--color-info)]"
                : "bg-[var(--color-surface-hover)] text-[var(--color-fg)]"}`}
            >
              <Icon className="size-3.5" aria-hidden="true" />
              {service.isDatabase && <span className="sr-only">Database or cache </span>}
              {service.displayName ?? service.name}
            </li>
          );
        })}
      </ul>

      <div className="relative mt-auto">
        <details className="group">
          <summary tabIndex={0} className={`mr-28 flex min-h-8 cursor-pointer list-none items-center gap-1.5 rounded-md py-2 text-xs font-medium text-[var(--color-fg-muted)] hover:text-[var(--color-fg)] max-lg:min-h-10 ${focus}`}>
            <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 group-open:rotate-180" />
            Setup details<span className="sr-only"> for {template.name}</span>
          </summary>
          <div className="mt-3 space-y-3 border-t border-[var(--color-border-strong)] pt-3 text-xs leading-5 text-[var(--color-fg-muted)]">
            <dl className="space-y-2">
              {template.services.map((service) => (
                <div key={service.name}>
                  <dt className="font-medium text-[var(--color-fg)]">
                    {service.name}{service.port && ` · Port ${service.port}`}
                  </dt>
                  <dd>{service.role}</dd>
                  <dd className="break-all font-mono text-[11px]">{service.image}</dd>
                </div>
              ))}
            </dl>
            <p className="flex items-center gap-2">
              <KeyRound aria-hidden="true" className="size-4" />
              {secrets} {secrets === 1 ? "secret" : "secrets"} generated at deploy time
            </p>
            <h4 className="font-semibold text-[var(--color-fg)]">Post-deploy setup checklist</h4>
            {primary && <p>Primary service <code>{primary.serviceName}:{primary.port}</code></p>}
            <ol className="list-decimal space-y-1 pl-4">
              {template.setupChecklist.map((item) => <li key={item}>{item}</li>)}
            </ol>
            {template.workflow && (
              <a
                download={template.workflow.filename}
                href={`data:application/json;charset=utf-8,${encodeURIComponent(template.workflow.json)}`}
                className={`inline-block rounded text-[var(--color-violet)] underline ${focus}`}
              >
                Download n8n workflow
              </a>
            )}
          </div>
        </details>
        <div className="absolute right-0 top-0">{deploy}</div>
      </div>
    </article>
  );
}

function NoResults() {
  return <div role="status" className="py-6 text-center text-sm text-[var(--color-fg-muted)]">No templates match your search.</div>;
}

function CommunityResults({ catalog, query, deployButton }: {
  catalog: Catalog;
  query: string;
  deployButton: (template: DokployTemplate) => React.ReactNode;
}) {
  if (catalog.loading) return (
    <div role="status" className="flex items-center gap-2 text-sm text-[var(--color-fg-muted)]">
      <Loader2 aria-hidden="true" className="size-4 animate-spin" /> Loading catalog…
    </div>
  );
  if (catalog.error || !catalog.templates?.length) return (
    <div className="space-y-3 text-sm">
      {catalog.error ? (
        <div role="alert" className="text-[var(--color-danger)]">{catalog.error}</div>
      ) : (
        <div role="status" className="text-[var(--color-fg-muted)]">
          No templates available (Dokploy could not reach its template source).
        </div>
      )}
      <button type="button" onClick={catalog.reload} className={`rounded-md border border-[var(--color-border-control)] px-3 py-2 text-xs hover:bg-[var(--color-surface)] ${focus}`}>Retry</button>
    </div>
  );

  const q = query.trim().toLowerCase();
  const results = catalog.templates.filter((template) =>
    [template.name, template.description, ...(template.tags ?? [])].some((text) => text?.toLowerCase().includes(q))
  );
  if (!results.length) return <NoResults />;
  return (
    <div className="divide-y divide-[var(--color-border-strong)]">
      <span role="status" className="sr-only">{results.length} {results.length === 1 ? "template" : "templates"}</span>
      {results.map((template) => (
        <article key={template.id} className="flex items-center gap-3 py-3">
          <TemplateLogo logo={template.logo} />
          <div className="min-w-0 flex-1">
            <h3 className="break-words text-sm font-medium">{template.name}</h3>
            <p className="line-clamp-2 text-xs leading-5 text-[var(--color-fg-muted)]" title={template.description}>{template.description}</p>
          </div>
          {deployButton(template)}
        </article>
      ))}
    </div>
  );
}

/** Dokploy's CDN sometimes returns HTML for a missing logo. */
function TemplateLogo({ logo }: { logo: string }) {
  const [failed, setFailed] = useState(false);
  if (!logo || failed) return <LayoutTemplate aria-hidden="true" className="size-6 shrink-0 text-[var(--color-fg-subtle)]" />;
  return (
    // eslint-disable-next-line @next/next/no-img-element -- community logos can use arbitrary remote hosts.
    <img src={logo} alt="" loading="lazy" referrerPolicy="no-referrer" className="size-6 shrink-0 object-contain" onError={() => setFailed(true)} />
  );
}
