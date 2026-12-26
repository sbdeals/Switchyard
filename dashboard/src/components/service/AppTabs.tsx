"use client";

import { useCallback, useEffect, useId, useRef, useState, useTransition } from "react";
import {
  Globe,
  ExternalLink,
  Plus,
  Loader2,
  GitBranch,
  Webhook,
  RotateCcw,
  Eye,
  EyeOff,
  Play,
  Trash2,
  Pencil,
  Power,
  Clock,
  X,
  Copy,
  Check,
} from "lucide-react";
import type {
  Application,
  AppDomain,
  AppDeployment,
  ApplicationPatch,
  BuildType,
  BuildTypePatch,
  CertificateType,
  DomainInput,
  HealthCheckSwarm,
  RestartCondition,
  RestartPolicySwarm,
  Schedule,
} from "@/lib/dokploy";
import {
  updateApplicationAction,
  saveAppBuildTypeAction,
  setAppDockerSourceAction,
  createDomainAction,
  generateDomainAction,
  updateDomainAction,
  deleteDomainAction,
  updateAppGitBranchAction,
  rollbackDeploymentAction,
  listSchedulesAction,
  createScheduleAction,
  updateScheduleAction,
  deleteScheduleAction,
  runScheduleAction,
  listScheduleExecutionsAction,
  type ScheduleExecution,
  loadServiceWebhookAction,
  loadServiceCommandsAction,
} from "@/lib/client-actions";
import {
  inputCls,
  Field,
  Info,
  SaveRow,
  DangerZone,
  PublicUrlBar,
  PrivateNetwork,
  GenerateUrlBtn,
  useFormValues,
  useSavedFlash,
} from "@/components/service/primitives";
import { cn } from "@/lib/utils";
import { isGitSource } from "@/lib/deploy-triggers";
import { DeployTriggerSettings } from "./DeployTriggerSettings";
import { HealthCheckSettings } from "./HealthChecks";
import { ServiceCronSettings } from "./ServiceCronSettings";
import { DomainHttpsToggle, useDomainHttps } from "@/components/service/DomainHttpsToggle";
import { DeploymentCommitInfo } from "@/components/service/DeploymentCommitInfo";
import { rollbackPlanner, type RollbackPlan } from "@/lib/rollback";
import {
  durationBarHeight,
  formatAbsoluteTime,
  formatDuration,
  formatRelativeTime,
  getDeploymentDuration,
  getDeployStats,
  isDeploymentRunning,
  sortDeployments,
} from "@/lib/deploy-stats";
import { AppDeployControls } from "@/components/service/AppDeployControls";
import { validateCron, validatePort, validateReplicas } from "@/lib/validation";
import { ResourceSettings } from "@/components/service/ResourceSettings";
import { ImageTagPicker } from "@/components/service/ImageTagPicker";
import { DomainStatus } from "@/components/service/DomainStatus";
import { AutoDomainNotice } from "@/components/service/AutoDomainNotice";
import { ComposeExportButton } from "@/components/service/ComposeExportDialog";
import type { DiagnosisTab } from "@/lib/deploy-diagnosis";
import { DiagnosisCard } from "@/components/service/DiagnosisCard";
import { ConfigAsCodePanel } from "@/components/service/ConfigAsCodePanel";
import { useDirtyGuard } from "@/components/DirtyGuard";
import { hasDirtyFields } from "@/lib/dirty-guard";
import { loadClientSecret } from "@/lib/client-secret-loader";
import { isServiceTransitioning } from "@/lib/service-meta";
import { BUILD_TYPE_LABELS, getBuilderLabel, hasAutomaticBuilder } from "@/lib/builder-display";

// Client-safe list of build types (dokploy.ts is server-only, so we can't import
// its BUILD_TYPES value into this client component — derive it from the labels).
const BUILD_TYPES = Object.keys(BUILD_TYPE_LABELS) as BuildType[];

const CERT_TYPES: CertificateType[] = ["none", "letsencrypt", "custom"];

export function AppOverviewTab({ app }: { app: Application }) {
  return (
    <div className="space-y-5">
      <AutoDomainNotice key={app.id} />
      <PublicUrlBar domains={app.domains} status={app.status} runtime={app.runtime} service={app} />

      <AppDeployControls app={app} />

      <PrivateNetwork host={app.appName} />

      <div className="grid grid-cols-2 gap-3">
        <Info label="Source" value={app.sourceType ?? "—"} />
        <Info
          label={app.sourceType === "docker" ? "Image" : "Repository"}
          value={app.dockerImage ?? app.repository ?? "—"}
          mono
        />
        {app.sourceType !== "docker" && app.branch && (
          <Info label="Branch" value={app.branch} mono />
        )}
        {app.sourceType !== "docker" && app.sourceType && (
          <Info label="Auto-deploy" value={app.autoDeploy ? "on push" : "off"} />
        )}
        <Info label="Builder" value={getBuilderLabel(app)} />
        <Info label="Replicas" value={String(app.replicas ?? 1)} />
      </div>
      <ComposeExportButton key={app.id} id={app.id} name={app.name} />
    </div>
  );
}

type DomainDraft = Omit<DomainInput, "port"> & { port: string };

/** Shared host/port/https/cert-type editor used by the add form and edit rows. */
function DomainFields({
  value,
  onChange,
  httpsOptions,
}: {
  value: DomainDraft;
  onChange: (patch: Partial<DomainDraft>) => void;
  httpsOptions?: ReturnType<typeof useDomainHttps>;
}) {
  return (
    <div className="space-y-3">
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <Field label="Host">
            <input
              value={value.host}
              onChange={(e) => onChange({ host: e.target.value })}
              placeholder="app.example.com"
              className={inputCls}
            />
          </Field>
        </div>
        <div className="w-24 shrink-0">
          <Field label="Container port">
            <input
              value={value.port}
              onChange={(e) => onChange({ port: e.target.value })}
              inputMode="numeric"
              className={inputCls}
            />
          </Field>
        </div>
      </div>
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <Field label="Certificate">
            <select
              value={httpsOptions && !httpsOptions.https ? "none" : value.certificateType}
              disabled={httpsOptions && !httpsOptions.https}
              onChange={(e) => onChange({ certificateType: e.target.value as CertificateType })}
              className={inputCls}
            >
              {CERT_TYPES.map((c) => (
                <option key={c} value={c}>
                  {c === "letsencrypt" ? "Let's Encrypt" : c === "none" ? "None (HTTP)" : "Custom"}
                </option>
              ))}
            </select>
          </Field>
        </div>
        {!httpsOptions && <label className="flex h-9 cursor-pointer items-center gap-2 rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface)] px-3 text-xs text-[var(--color-fg-muted)] max-lg:min-h-10">
          <input
            type="checkbox"
            checked={value.https}
            onChange={(e) => onChange({ https: e.target.checked })}
          />
          HTTPS
        </label>}
      </div>
      {httpsOptions && <DomainHttpsToggle {...httpsOptions} />}
    </div>
  );
}

function toInput(d: AppDomain): DomainDraft {
  return {
    host: d.host,
    port: String(d.port ?? 80),
    https: d.https,
    certificateType: d.certificateType,
    path: d.path ?? "/",
  };
}

/** One attached domain: display row that expands into an inline editor. */
function DomainRow({ d, appId }: { d: AppDomain; appId: string }) {
  const [editing, setEditing] = useState(false);
  // Only what has been typed. The rest follows the link: its port can still get corrected.
  const [typed, setTyped] = useState<Partial<DomainDraft>>({});
  const draft: DomainDraft = { ...toInput(d), ...typed };
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  useDirtyGuard("Domains", editing && hasDirtyFields(draft, toInput(d)));

  function save() {
    if (!draft.host.trim()) return;
    const validationError = validatePort(draft.port, "Container port");
    setError(validationError);
    if (validationError) return;
    start(async () => {
      const res = await updateDomainAction(d.domainId, { ...draft, port: Number(draft.port) });
      if (res.ok) setEditing(false);
      else setError(res.error);
    });
  }

  function remove() {
    if (!confirm(`Remove domain "${d.host}"?`)) return;
    setError(null);
    start(async () => {
      const res = await deleteDomainAction(d.domainId, appId);
      if (!res.ok) setError(res.error);
    });
  }

  if (editing) {
    return (
      <div className="space-y-3 rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface)] p-3">
        <DomainFields value={draft} onChange={(patch) => setTyped((v) => ({ ...v, ...patch }))} />
        {error && <p role="alert" className="text-xs text-[var(--color-danger)]">{error}</p>}
        <div className="flex items-center justify-end gap-2">
          <button
            onClick={() => {
              setEditing(false);
              setError(null);
            }}
            disabled={pending}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-border-strong)] px-3 py-2 text-xs font-medium text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)] disabled:opacity-40"
          >
            <X className="size-3.5" /> Cancel
          </button>
          <button
            onClick={save}
            disabled={pending || !draft.host.trim()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--color-brand-strong)] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[var(--color-brand-deep)] disabled:opacity-40"
          >
            {pending && <Loader2 className="size-4 animate-spin" />}
            Save
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)]">
      <div className="flex items-center gap-2 px-3 py-2 text-sm">
        <Globe className="size-3.5 shrink-0 text-[var(--color-brand)]" />
        <a
          href={`${d.https ? "https" : "http"}://${d.host}`}
          target="_blank"
          rel="noreferrer"
          className="flex min-w-0 flex-1 items-center gap-1.5 truncate hover:underline"
        >
          <span className="truncate">{d.host}</span>
          {d.port && <span className="text-xs text-[var(--color-fg-subtle)]">:{d.port}</span>}
          <ExternalLink className="size-3 shrink-0 text-[var(--color-fg-subtle)]" />
        </a>
        <span className="shrink-0 rounded-full border border-[var(--color-border)] px-1.5 py-0.5 text-[10px] text-[var(--color-fg-subtle)]">
          {d.certificateType === "letsencrypt" ? "LE" : d.https ? "HTTPS" : "HTTP"}
        </span>
        <button
          onClick={() => {
            setTyped({});
            setEditing(true);
          }}
          disabled={pending}
          className="flex shrink-0 items-center justify-center rounded-md p-1 text-[var(--color-fg-subtle)] hover:text-[var(--color-fg)] disabled:opacity-40"
          title="Edit domain"
          aria-label="Edit domain"
          aria-expanded={editing}
        >
          <Pencil className="size-3.5" />
        </button>
        <button
          onClick={remove}
          disabled={pending}
          className="flex shrink-0 items-center justify-center rounded-md p-1 text-[var(--color-fg-subtle)] hover:text-[var(--color-danger)] disabled:opacity-40"
          title="Remove domain"
          aria-label="Remove domain"
        >
          {pending ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
        </button>
        {error && <span role="alert" className="text-xs text-[var(--color-danger)]">{error}</span>}
      </div>
      <DomainStatus serviceType="application" serviceId={appId} domainId={d.domainId} host={d.host} https={d.https} path={d.path} />
    </div>
  );
}

const NEW_DOMAIN: Omit<DomainDraft, "port"> = {
  host: "",
  https: false,
  certificateType: "letsencrypt",
  path: "/",
};

export function DomainsTab({ app }: { app: Application }) {
  const emptyDraft: DomainDraft = {
    ...NEW_DOMAIN,
    port: String(app.suggestedDomainPort ?? (app.sourceType === "docker" ? 80 : 3000)),
  };
  // Only what has been typed. The port follows the app's until somebody types one.
  const [typed, setTyped] = useState<Partial<DomainDraft>>({});
  const draft: DomainDraft = { ...emptyDraft, ...typed };
  const httpsOptions = useDomainHttps(draft.host);
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [generated, setGenerated] = useState<string | null>(null);
  useDirtyGuard("Domains", hasDirtyFields(draft, emptyDraft));

  function add() {
    if (!draft.host.trim()) return;
    const validationError = validatePort(draft.port, "Container port");
    setError(validationError);
    setGenerated(null);
    if (validationError) return;
    start(async () => {
      const res = await createDomainAction(app.id, { ...draft, port: Number(draft.port), https: httpsOptions.https });
      if (res.ok) setTyped({});
      else setError(res.error);
    });
  }

  // Attach a random routable host with no typing, on the form's current port.
  function generate() {
    const validationError = validatePort(draft.port, "Container port");
    setError(validationError);
    setGenerated(null);
    if (validationError) return;
    start(async () => {
      const res = await generateDomainAction(app.id, app.appName, Number(draft.port));
      if (res.ok) setGenerated(res.host);
      else setError(res.error);
    });
  }

  return (
    <div className="space-y-4">
      <AutoDomainNotice key={app.id} />
      <p className="text-xs text-[var(--color-fg-muted)]">
        Attach a domain and point its DNS at this server. Choose HTTPS and a certificate
        for encrypted connections.
      </p>
      {app.sourceType !== "docker" && (
        <p className="text-xs text-[var(--color-fg-muted)]">
          Changing the primary domain’s container port also updates Switchyard-provided PORT in Variables.
          Redeploy to apply it to the app. A PORT you set yourself is preserved.
        </p>
      )}

      {app.domains.length > 0 ? (
        <div className="space-y-2">
          {app.domains.map((d) => (
            <DomainRow key={d.domainId} d={d} appId={app.id} />
          ))}
        </div>
      ) : (
        <p className="text-xs text-[var(--color-fg-subtle)]">No domains attached.</p>
      )}

      <div className="space-y-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-elevated)] p-3">
        <div className="text-xs font-medium text-[var(--color-fg-muted)]">Add a domain</div>
        <DomainFields
          value={draft}
          onChange={(patch) => setTyped((v) => ({ ...v, ...patch }))}
          httpsOptions={httpsOptions}
        />
        <div className="flex items-center justify-between gap-2">
          <GenerateUrlBtn pending={pending} onClick={generate} />
          <button
            onClick={add}
            disabled={pending || !draft.host.trim()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--color-brand-strong)] px-3 py-2 text-xs font-semibold text-white hover:bg-[var(--color-brand-deep)] disabled:opacity-40"
          >
            {pending ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
            Add
          </button>
        </div>
        <p className="text-[10px] text-[var(--color-fg-subtle)]">
          Generate URL attaches a random host on port {draft.port} — no typing needed.
        </p>
      </div>
      {generated && (
        <p role="status" className="text-xs text-[var(--color-ok)]">
          Attached {generated} — it appears in the list above.
        </p>
      )}
      {error && <p role="alert" className="text-xs text-[var(--color-danger)]">{error}</p>}
    </div>
  );
}

export function DeploymentsTab({ app, onNavigate, onOpenDeployment }: { app: Application; onNavigate: (tab: DiagnosisTab) => void; onOpenDeployment?: (id: string) => void }) {
  return (
    <div className="space-y-6">
      {app.sourceType === "git" && <AutoDeployPanel app={app} />}
      <DeploymentHistory deployments={app.deployments} serviceId={app.id} busy={isServiceTransitioning(app.status, app.runtime, app)} serviceKind="application" onNavigate={onNavigate} onOpenDeployment={onOpenDeployment} />
    </div>
  );
}

function WebhookUrl({ app }: { app: Application }) {
  const [url, setUrl] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(false);

  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  async function load(copy: boolean) {
    setPending(true);
    setError(null);
    setCopied(false);
    try {
      const res = await loadServiceWebhookAction(app.id);
      if (!live.current) return;
      if (!res.ok || !res.webhookUrl) {
        setError("Could not load deploy webhook.");
        return;
      }
      if (copy) {
        await navigator.clipboard.writeText(res.webhookUrl);
        if (live.current) setCopied(true);
      } else {
        setUrl(res.webhookUrl);
      }
    } catch {
      if (live.current) setError(copy ? "Could not copy deploy webhook." : "Could not load deploy webhook.");
    } finally {
      if (live.current) setPending(false);
    }
  }

  if (!app.hasWebhook) {
    return (
      <p className="text-xs text-[var(--color-fg-subtle)]">
        No webhook token yet — deploy the app once to generate one.
      </p>
    );
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-code-bg)] p-2.5">
        <code className="flex-1 truncate font-mono text-[11px] text-[var(--color-fg-muted)]">
          {url ?? "••••••••••••••••"}
        </code>
        <button
          type="button"
          onClick={() => url ? setUrl(null) : void load(false)}
          disabled={pending}
          aria-label={url ? "Hide deploy webhook" : "Reveal deploy webhook"}
          className="inline-flex items-center gap-1 text-xs text-[var(--color-fg-subtle)] hover:text-[var(--color-fg)] disabled:opacity-40"
        >
          {pending ? <Loader2 className="size-3.5 animate-spin" /> : url ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
          {url ? "Hide" : "Reveal"}
        </button>
        <button
          type="button"
          onClick={() => void load(true)}
          disabled={pending}
          aria-label="Copy deploy webhook"
          className="shrink-0 rounded-md p-1 text-[var(--color-fg-subtle)] hover:text-[var(--color-fg)] disabled:opacity-40"
        >
          {copied ? <Check className="size-3.5 text-[var(--color-ok)]" /> : <Copy className="size-3.5" />}
          <span aria-live="polite" className="sr-only">{copied ? "Copied" : ""}</span>
        </button>
      </div>
      {error && <p role="alert" className="text-xs text-[var(--color-danger)]">{error}</p>}
    </div>
  );
}

/**
 * Existing custom-git branch and webhook settings; trigger controls live in Settings.
 */
function AutoDeployPanel({ app }: { app: Application }) {
  const { values: { branch }, stored, edit, keep } = useFormValues({ branch: app.branch ?? "main" });
  const [saving, start] = useTransition();
  const [saved, flashSaved] = useSavedFlash();
  const [error, setError] = useState<string | null>(null);

  const dirty = branch.trim() !== stored.branch.trim();
  useDirtyGuard("Deployments", dirty);

  function save() {
    setError(null);
    start(async () => {
      const res = await updateAppGitBranchAction(app.id, branch);
      if (res.ok) {
        keep({ branch: branch.trim() });
        flashSaved();
      } else setError(res.error);
    });
  }

  return (
    <div className="space-y-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
      <div className="flex items-center gap-2">
        <Webhook className="size-4 text-[var(--color-brand)]" />
        <h3 className="text-sm font-semibold">Push to deploy</h3>
      </div>

      <Field label="Deploy webhook URL" hint="add to your Git host">
        <WebhookUrl key={app.id} app={app} />
      </Field>
      <p className="text-[11px] leading-relaxed text-[var(--color-fg-subtle)]">
        Add this as a push webhook in your Git host (GitHub: Settings → Webhooks,
        content type <span className="font-mono">application/json</span>). If Dokploy
        is reachable at a public domain, replace the host with that address. A push
        to <span className="font-mono">{branch || "main"}</span> then redeploys this
        app while auto-deploy is on.
      </p>

      <Field label="Branch">
        <div className="relative">
          <GitBranch className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[var(--color-fg-subtle)]" />
          <input
            value={branch}
            onChange={(e) => edit({ branch: e.target.value })}
            placeholder="main"
            maxLength={255}
            className={`${inputCls} pl-8`}
          />
        </div>
      </Field>
      <p className="text-[11px] text-[var(--color-fg-subtle)]">
        Manage auto-deploy on push and watch paths under Settings → Deploy triggers.
      </p>

      <SaveRow saving={saving} saved={saved} error={error} disabled={!dirty} onSave={save} />
    </div>
  );
}

export function DeploymentHistory({ deployments: history, serviceId, busy = false, serviceKind, onNavigate, onOpenDeployment }: {
  deployments: AppDeployment[];
  serviceId?: string;
  busy?: boolean;
  serviceKind: "application" | "compose";
  onNavigate: (tab: DiagnosisTab) => void;
  onOpenDeployment?: (id: string) => void;
}) {
  const [now, setNow] = useState<number | null>(null);
  const deployments = sortDeployments(history);
  const stats = getDeployStats(history);
  const rollbackFor = rollbackPlanner(deployments);
  const lastSuccessfulAt = stats.lastSuccessful?.finishedAt && Number.isFinite(Date.parse(stats.lastSuccessful.finishedAt))
    ? stats.lastSuccessful.finishedAt
    : stats.lastSuccessful?.createdAt;
  const bars = [...stats.recent].reverse().map((deployment) => ({
    deployment,
    duration: getDeploymentDuration(deployment, now ?? NaN),
  }));
  const maxDuration = Math.max(0, ...bars.map(({ duration }) => duration ?? 0));
  const missingTimingCount = stats.recent.filter((deployment) =>
    (["done", "error", "cancelled"].includes(deployment.status) || isDeploymentRunning(deployment)) &&
    getDeploymentDuration(deployment, Date.parse(deployment.startedAt ?? "")) === null
  ).length;
  const color = (s: string) =>
    s === "done" ? "var(--color-ok)" : s === "error" ? "var(--color-danger)" : s === "running" ? "var(--color-warn)" : "var(--color-idle)";

  useEffect(() => {
    const initialTick = window.setTimeout(() => setNow(Date.now()), 0);
    const running = history.filter(isDeploymentRunning);
    const tick = running.some((deployment) => getDeploymentDuration(deployment, Date.now()) !== null)
      ? window.setInterval(() => setNow(Date.now()), 1000)
      : undefined;
    return () => {
      window.clearTimeout(initialTick);
      window.clearInterval(tick);
    };
  }, [history]);

  return (
    <div className="space-y-2">
      {stats.recent.length > 0 && (
        <section aria-label="Deployment insights" className="space-y-3 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-sm font-semibold">Last {stats.recent.length} {stats.recent.length === 1 ? "deployment" : "deployments"}</h3>
            <svg
              width={bars.length * 10}
              height={36}
              viewBox={`0 0 ${bars.length * 10} 36`}
              role="img"
              aria-label="Deployment durations, oldest to newest. Green: successful; red: failed; grey: other. Dashes: duration unavailable."
            >
              {bars.map(({ deployment, duration }, index) => {
                const height = durationBarHeight(duration, maxDuration);
                const barColor = deployment.status === "done"
                  ? "var(--color-ok)"
                  : deployment.status === "error" ? "var(--color-danger)" : "var(--color-idle)";
                return (
                  <g key={deployment.deploymentId}>
                    <title>{`${deployment.title}: ${deployment.status}, ${duration === null ? "duration unavailable" : formatDuration(duration)}. ${formatAbsoluteTime(deployment.createdAt)}`}</title>
                    {duration === null ? (
                      <line x1={index * 10 + 1} x2={index * 10 + 7} y1={34} y2={34} stroke={barColor} strokeWidth={2} />
                    ) : (
                      <rect x={index * 10 + 1} y={34 - height} width={6} height={height} rx={1} fill={barColor} />
                    )}
                  </g>
                );
              })}
            </svg>
          </div>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div title="Successful deploys divided by successful and failed deploys. Cancelled, queued and running deploys are excluded.">
              <dt className="text-[11px] text-[var(--color-fg-subtle)]">Success rate</dt>
              <dd className="mt-1 text-sm font-medium tabular-nums">{stats.successRate === null ? "—" : `${Math.round(stats.successRate)}%`}</dd>
            </div>
            <div title={stats.medianDurationMs === null ? "duration unavailable" : "Median completed deployment duration"}>
              <dt className="text-[11px] text-[var(--color-fg-subtle)]">Median duration</dt>
              <dd className="mt-1 text-sm font-medium tabular-nums">{formatDuration(stats.medianDurationMs)}</dd>
            </div>
            <div title={stats.p90DurationMs === null ? "duration unavailable" : "90th percentile completed deployment duration"}>
              <dt className="text-[11px] text-[var(--color-fg-subtle)]">p90 duration</dt>
              <dd className="mt-1 text-sm font-medium tabular-nums">{formatDuration(stats.p90DurationMs)}</dd>
            </div>
            <div title={lastSuccessfulAt ? formatAbsoluteTime(lastSuccessfulAt) : "No successful deployment in this history"}>
              <dt className="text-[11px] text-[var(--color-fg-subtle)]">Last successful</dt>
              <dd className="mt-1 text-sm font-medium">{lastSuccessfulAt && now !== null ? formatRelativeTime(lastSuccessfulAt, now) : "—"}</dd>
            </div>
          </dl>
          <p className="text-[10px] text-[var(--color-fg-subtle)]">
            {stats.durationCount} completed duration {stats.durationCount === 1 ? "sample" : "samples"}.
            {missingTimingCount > 0 && <> {missingTimingCount} {missingTimingCount === 1 ? "deployment is" : "deployments are"} missing timing data.</>}
          </p>
        </section>
      )}
      <p className="mb-1 text-xs text-[var(--color-fg-muted)]">Deployment history (newest first).</p>
      {deployments.length === 0 ? (
        <p className="text-xs text-[var(--color-fg-subtle)]">No deployments yet.</p>
      ) : (
        deployments.map((d) => {
          const duration = getDeploymentDuration(d, now ?? NaN);
          const durationLabel = duration === null
            ? "duration unavailable"
            : `${isDeploymentRunning(d) ? "running " : ""}${formatDuration(duration)}`;
          return (
            <div
              key={d.deploymentId}
              className="space-y-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2.5"
            >
              {onOpenDeployment && (
                <button
                  type="button"
                  onClick={() => onOpenDeployment(d.deploymentId)}
                  aria-label={`Open deployment: ${d.title} (${d.status})`}
                  className="flex w-full items-center justify-between gap-2 rounded text-left text-sm font-medium hover:text-[var(--color-brand)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-brand)]"
                >
                  <span className="truncate">{d.title}</span>
                  <span className="shrink-0 text-xs text-[var(--color-fg-muted)]">View deployment →</span>
                </button>
              )}
              <div className="flex items-center gap-3">
              <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: color(d.status) }} />
              {d.rollbackId && <span className="sr-only">{d.status}</span>}
              <div className="min-w-0 flex-1">
                {!d.commit?.subject && !onOpenDeployment && <div className="truncate text-sm">{d.title}</div>}
                <DeploymentCommitInfo commit={d.commit} />
                {d.description && d.description !== d.title && (
                  <p className="whitespace-pre-wrap break-words text-xs text-[var(--color-fg-muted)]">{d.description}</p>
                )}
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[var(--color-fg-subtle)]">
                  <span title={formatAbsoluteTime(d.createdAt)}>
                    {now === null ? "—" : formatRelativeTime(d.createdAt, now)}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span title={durationLabel} aria-label={durationLabel} className="tabular-nums">
                    {duration === null ? "—" : durationLabel}
                  </span>
                </div>
              </div>
              {d.rollbackId && serviceId && serviceKind === "application" ? (
                <RollbackButton plan={rollbackFor(d.deploymentId)} serviceId={serviceId} disabled={busy} />
              ) : (
                <span className="text-xs capitalize text-[var(--color-fg-muted)]">{d.status}</span>
              )}
            </div>
              {d.status === "error" && (
                <DiagnosisCard deploymentId={d.deploymentId} serviceKind={serviceKind} onNavigate={onNavigate} />
              )}
            </div>
          );
        })
      )}
    </div>
  );
}

/** Restore a past deployment's image snapshot (Dokploy image-based rollback). */
function RollbackButton({ plan, serviceId, disabled }: { plan: RollbackPlan<AppDeployment>; serviceId: string; disabled: boolean }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  function rollback() {
    if (pending || disabled || !plan.ok) return;
    const { current, target } = plan;
    const label = (row: AppDeployment) => row.commit?.sha ?? row.metadata?.image ?? row.deploymentId;
    if (!confirm(`Restore the recorded image for "${target.title}"?\n${label(current)} → ${label(target)}`)) return;
    setError(null);
    start(async () => {
      const res = await rollbackDeploymentAction(target.deploymentId, serviceId, current.deploymentId);
      if (!res.ok) setError(res.error);
    });
  }
  return (
    <div className="flex flex-col items-end gap-1">
      <button
        onClick={rollback}
        disabled={pending || disabled || !plan.ok}
        aria-description={plan.ok ? undefined : plan.error}
        title="Roll back to this deployment"
        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-border-strong)] px-2.5 py-1.5 text-xs font-medium text-[var(--color-fg-muted)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-fg)] disabled:opacity-40"
      >
        {pending ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCcw className="size-3.5" />}
        Roll back
      </button>
      {error && <span role="alert" className="text-[11px] text-[var(--color-danger)]">{error}</span>}
    </div>
  );
}

/** Small "redeploy after saving" checkbox shared by the build sub-forms. */
function RedeployToggle({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="flex items-center gap-2 text-xs text-[var(--color-fg-muted)] max-lg:min-h-10">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="accent-[var(--color-brand)]"
      />
      Redeploy now to apply
    </label>
  );
}

/**
 * Build configuration: the build strategy (Nixpacks / Dockerfile / Railpack /
 * …) and Dockerfile options for source-built apps, private registry
 * credentials for docker-image apps, and the custom start command for either.
 * Build-strategy and image changes only take effect on the next deploy, so each
 * sub-form offers an optional redeploy.
 */
export function AppBuildTab({ app }: { app: Application }) {
  const isDocker = app.sourceType === "docker";
  const [commandRevision, setCommandRevision] = useState(0);
  return (
    <div className="space-y-6">
      {isDocker ? <DockerSourceForm app={app} /> : <BuildStrategyForm app={app} />}
      <AppCommandEditor key={app.id} app={app} commandRevision={commandRevision} />
      <ConfigAsCodePanel key={`ConfigAsCodePanel:${app.id}`} app={app} onCommandChange={() => setCommandRevision(v => v + 1)} />
    </div>
  );
}

/** What is stored for what was typed. */
function asSaved<T extends { dockerfile: string; contextPath: string; buildStage: string }>(values: T): T {
  return {
    ...values, dockerfile: values.dockerfile.trim() || "Dockerfile", contextPath: values.contextPath.trim(), buildStage: values.buildStage.trim(),
  };
}

function BuildStrategyForm({ app }: { app: Application }) {
  const { values, stored, edit, keep } = useFormValues({
    buildType: app.buildType ?? "nixpacks",
    dockerfile: app.dockerfile ?? "Dockerfile",
    contextPath: app.dockerContextPath ?? "",
    buildStage: app.dockerBuildStage ?? "",
  });
  const { buildType, dockerfile, contextPath, buildStage } = values;
  const next = asSaved(values), before = asSaved(stored);
  const [builderTouched, setBuilderTouched] = useState(false);
  const [redeploy, setRedeploy] = useState(false);
  const [saving, startSave] = useTransition();
  const [saved, flashSaved] = useSavedFlash();
  const [error, setError] = useState<string | null>(null);

  const dirty =
    builderTouched ||
    buildType !== before.buildType ||
    (buildType === "dockerfile" &&
      (next.dockerfile !== before.dockerfile || next.contextPath !== before.contextPath || next.buildStage !== before.buildStage));
  useDirtyGuard("Build", dirty);

  function save() {
    if (redeploy && isServiceTransitioning(app.status, app.runtime, app)) return;
    setError(null);
    const patch: BuildTypePatch = { buildType };
    if (buildType === "dockerfile") {
      patch.dockerfile = next.dockerfile;
      patch.dockerContextPath = next.contextPath || null;
      patch.dockerBuildStage = next.buildStage || null;
    }
    startSave(async () => {
      const res = await saveAppBuildTypeAction(app.id, patch, redeploy);
      if (res.ok) {
        setBuilderTouched(false);
        keep(next);
        flashSaved();
      }
      else setError(res.error);
    });
  }

  return (
    <div className="space-y-3">
      <h3 className="text-sm font-semibold text-[var(--color-fg)]">Build strategy</h3>
      <p className="break-words text-xs text-[var(--color-fg-muted)]" role="status">
        Builder: {getBuilderLabel(app)}
      </p>
      {hasAutomaticBuilder(app) && (
        <div className="space-y-2">
          <p className="text-xs text-[var(--color-fg-subtle)]">
            The builder is detected again when the repository, branch, or build path changes.
            Save a choice to keep using that builder.
          </p>
          {!dirty && (
            <button
              type="button"
              onClick={save}
              disabled={saving}
              className="rounded-lg border border-[var(--color-border-strong)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--color-surface-hover)] disabled:opacity-40"
            >
              Keep this builder
            </button>
          )}
        </div>
      )}
      <Field label="Build type" hint="applies on next deploy">
        <select
          value={buildType}
          onChange={(e) => {
            edit({ buildType: e.target.value as BuildType });
            setBuilderTouched(true);
          }}
          className={inputCls}
        >
          {BUILD_TYPES.map((bt) => (
            <option key={bt} value={bt}>
              {BUILD_TYPE_LABELS[bt]}
            </option>
          ))}
        </select>
      </Field>

      {buildType === "dockerfile" && (
        <div className="space-y-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3">
          <Field label="Dockerfile path" hint={`relative to ${app.buildPath?.replace(/^\/+|\/+$/g, "") || (app.sourceType === "drop" ? "the uploaded folder" : "the repo root")}`}>
            <input
              value={dockerfile}
              onChange={(e) => edit({ dockerfile: e.target.value })}
              placeholder="Dockerfile"
              className={inputCls}
            />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Build context" hint="optional">
              <input
                value={contextPath}
                onChange={(e) => edit({ contextPath: e.target.value })}
                placeholder="."
                className={inputCls}
              />
            </Field>
            <Field label="Build stage" hint="optional target">
              <input
                value={buildStage}
                onChange={(e) => edit({ buildStage: e.target.value })}
                placeholder="—"
                className={inputCls}
              />
            </Field>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <RedeployToggle checked={redeploy} onChange={setRedeploy} />
        <SaveRow saving={saving} saved={saved} error={error} disabled={!dirty || (redeploy && isServiceTransitioning(app.status, app.runtime, app))} onSave={save} />
      </div>
    </div>
  );
}

function DockerSourceForm({ app }: { app: Application }) {
  const { values: { image, registryUrl, username }, stored, edit, keep } = useFormValues({
    image: app.dockerImage ?? "", registryUrl: app.registryUrl ?? "", username: app.registryUsername ?? "",
  });
  const [password, setPassword] = useState("");
  const [clearCredentials, setClearCredentials] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [redeploy, setRedeploy] = useState(false);
  const [saving, startSave] = useTransition();
  const [saved, flashSaved] = useSavedFlash();
  const [error, setError] = useState<string | null>(null);

  // Only what changed is sent: the server rereads the rest.
  const newUrl = registryUrl.trim() === stored.registryUrl ? undefined : registryUrl.trim();
  const newUsername = username.trim() === stored.username ? undefined : username.trim() || undefined;
  const dirty =
    image.trim() !== stored.image ||
    newUrl !== undefined ||
    newUsername !== undefined ||
    password !== "" ||
    clearCredentials;
  useDirtyGuard("Build", dirty);

  function save() {
    if (redeploy && isServiceTransitioning(app.status, app.runtime, app)) return;
    setError(null);
    startSave(async () => {
      const res = await setAppDockerSourceAction(
        app.id,
        image,
        {
          username: newUsername,
          password: password || undefined,
          registryUrl: newUrl,
          clearCredentials,
        },
        redeploy
      );
      if (res.ok) {
        setPassword("");
        setClearCredentials(false);
        keep({
          image: image.trim(),
          registryUrl: clearCredentials ? "" : newUrl ?? stored.registryUrl,
          username: clearCredentials ? "" : newUsername ?? stored.username,
        });
        flashSaved();
      } else setError(res.error);
    });
  }

  return (
    <div className="space-y-3">
      <h3 className="text-sm font-semibold text-[var(--color-fg)]">Image &amp; registry</h3>
      <ImageTagPicker image={image} currentImage={app.dockerImage ?? ""} onChange={(next) => edit({ image: next })} />
      <div className="space-y-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3">
        <p className="text-[11px] text-[var(--color-fg-subtle)]">
          Leave username or password blank to keep saved credentials. Clear credentials for public images.
        </p>
        <Field label="Registry URL" hint="optional">
          <input
            value={registryUrl}
            onChange={(e) => edit({ registryUrl: e.target.value })}
            disabled={clearCredentials}
            placeholder="registry.example.com"
            className={inputCls}
          />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Username">
            <input
              value={username}
              onChange={(e) => edit({ username: e.target.value })}
              disabled={clearCredentials}
              autoComplete="off"
              className={inputCls}
            />
          </Field>
          <Field label="Password">
            <div className="relative">
              <input
                type={showPassword ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={app.hasRegistryPassword ? "Password saved — leave blank to keep" : ""}
                disabled={clearCredentials}
                autoComplete="off"
                className={`${inputCls} max-lg:pr-12`}
              />
              <button
                type="button"
                onClick={() => setShowPassword((s) => !s)}
                aria-label={showPassword ? "Hide password" : "Show password"}
                aria-pressed={showPassword}
                className="absolute inset-y-0 right-2 flex items-center justify-center text-[var(--color-fg-subtle)] hover:text-[var(--color-fg)]"
              >
                {showPassword ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
              </button>
            </div>
          </Field>
        </div>
        <label className="flex items-center gap-2 text-xs text-[var(--color-fg-muted)]">
          <input
            type="checkbox"
            checked={clearCredentials}
            onChange={(e) => setClearCredentials(e.target.checked)}
            className="accent-[var(--color-brand)]"
          />
          Clear credentials (including registry URL) on save
        </label>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <RedeployToggle checked={redeploy} onChange={setRedeploy} />
        <SaveRow saving={saving} saved={saved} error={error} disabled={!dirty || (redeploy && isServiceTransitioning(app.status, app.runtime, app))} onSave={save} />
      </div>
    </div>
  );
}

function AppCommandEditor({ app, healthcheck = false, commandRevision }: {
  app: Application; healthcheck?: boolean; commandRevision?: number;
}) {
  const [commands, setCommands] = useState<Pick<Application, "command" | "healthCheckSwarm"> | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => loadClientSecret(
    () => loadServiceCommandsAction("application", app.id),
    (res) => {
      if (res.ok) {
        setError(null);
        setCommands({ command: res.command, healthCheckSwarm: res.healthCheckSwarm });
      } else setError("Could not load service commands.");
    },
    () => setError("Could not load service commands."),
  ), [app.id, commandRevision]);

  if (error) return <p role="alert" className="text-xs text-[var(--color-danger)]">{error}</p>;
  if (!commands) {
    return (
      <div role="status" aria-label="Loading service commands" className="flex items-center gap-2 text-xs text-[var(--color-fg-subtle)]">
        <Loader2 className="size-4 animate-spin" /> Loading service commands…
      </div>
    );
  }
  const loadedApp = { ...app, ...commands };
  return healthcheck ? (
    <HealthCheckForm app={loadedApp} onSaved={(healthCheckSwarm) => setCommands({ ...commands, healthCheckSwarm })} />
  ) : (
    <StartCommandForm app={loadedApp} onSaved={(command) => setCommands({ ...commands, command })} />
  );
}

function StartCommandForm({ app, onSaved }: { app: Application; onSaved: (command: string | null) => void }) {
  const { values: { command }, stored, edit, keep } = useFormValues({ command: app.command ?? "" });
  const [redeploy, setRedeploy] = useState(false);
  const [saving, startSave] = useTransition();
  const [saved, flashSaved] = useSavedFlash();
  const [error, setError] = useState<string | null>(null);

  const dirty = command.trim() !== stored.command.trim();
  useDirtyGuard("Build", dirty);

  function save() {
    if (redeploy && isServiceTransitioning(app.status, app.runtime, app)) return;
    setError(null);
    startSave(async () => {
      const res = await updateApplicationAction(
        app.id,
        { command: command.trim() || null },
        redeploy
      );
      if (res.ok) {
        keep({ command: command.trim() });
        onSaved(command.trim() || null);
        flashSaved();
      }
      else setError(res.error);
    });
  }

  return (
    <div className="space-y-3">
      <h3 className="text-sm font-semibold text-[var(--color-fg)]">Start command</h3>
      <Field label="Custom run command" hint="blank = image/build default">
        <input
          value={command}
          onChange={(e) => edit({ command: e.target.value })}
          placeholder="e.g. node dist/server.js"
          className={`${inputCls} font-mono`}
        />
      </Field>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <RedeployToggle checked={redeploy} onChange={setRedeploy} />
        <SaveRow saving={saving} saved={saved} error={error} disabled={!dirty || (redeploy && isServiceTransitioning(app.status, app.runtime, app))} onSave={save} />
      </div>
    </div>
  );
}

// --- Deploy tab (Swarm runtime settings) ------------------------------------

// Docker Swarm expresses HealthConfig/RestartPolicy durations in nanoseconds.
// We show friendly seconds in the UI and convert at the boundary.
const NS_PER_SEC = 1_000_000_000;
const secToNs = (s: string) => Math.round(Number(s) * NS_PER_SEC);
const nsToSec = (ns?: number) =>
  ns == null ? "" : String(Number((ns / NS_PER_SEC).toFixed(3)));

/** Render Docker's health-check Test array back into a plain command string. */
function decodeTest(test?: string[]): string {
  if (!test || test.length === 0) return "";
  if (test[0] === "CMD-SHELL" || test[0] === "CMD") return test.slice(1).join(" ");
  if (test[0] === "NONE") return "";
  return test.join(" ");
}

function DeploySection({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-3 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
      <div>
        <h3 className="text-sm font-semibold text-[var(--color-fg)]">{title}</h3>
        {hint && <p className="mt-0.5 text-xs text-[var(--color-fg-subtle)]">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

/** Shared save state for a Deploy sub-form, with an opt-in redeploy toggle. */
function useDeploySave(app: Application) {
  const [redeploy, setRedeploy] = useState(false);
  const [saving, startSave] = useTransition();
  const [saved, flashSaved] = useSavedFlash();
  const [error, setError] = useState<string | null>(null);
  const save = (patch: ApplicationPatch, onSaved?: () => void) => {
    if (redeploy && isServiceTransitioning(app.status, app.runtime, app)) return;
    setError(null);
    startSave(async () => {
      const res = await updateApplicationAction(app.id, patch, redeploy);
      if (res.ok) {
        onSaved?.();
        flashSaved();
      }
      else setError(res.error);
    });
  };
  return { redeploy, setRedeploy, saving, saved, error, save };
}

function ReplicasForm({ app }: { app: Application }) {
  const { values: { replicas }, stored, edit, keep } = useFormValues({ replicas: String(app.replicas ?? 1) });
  const { redeploy, setRedeploy, saving, saved, error, save } = useDeploySave(app);
  const dirty = replicas !== "" && replicas !== stored.replicas;
  const invalid = dirty ? validateReplicas(Number(replicas)) : null;
  useDirtyGuard("Deploy", dirty);

  return (
    <DeploySection
      title="Replicas"
      hint="Number of container instances Swarm keeps running."
    >
      <div className="w-32">
        <Field label="Instances">
          <input
            value={replicas}
            onChange={(e) => edit({ replicas: e.target.value.replace(/[^0-9]/g, "") })}
            inputMode="numeric"
            placeholder="1"
            className={inputCls}
          />
        </Field>
      </div>
      <div className="flex items-center justify-between gap-2">
        <RedeployToggle checked={redeploy} onChange={setRedeploy} />
        <SaveRow
          saving={saving}
          saved={saved}
          error={invalid ?? error}
          disabled={!dirty || invalid !== null || (redeploy && isServiceTransitioning(app.status, app.runtime, app))}
          onSave={() => save({ replicas: Number(replicas) }, () => keep({ replicas }))}
        />
      </div>
    </DeploySection>
  );
}

function RestartPolicyForm({ app }: { app: Application }) {
  const { values: { condition, maxAttempts }, stored, edit, keep } = useFormValues<{ condition: string; maxAttempts: string }>({
    condition: app.restartPolicySwarm?.Condition ?? "",
    maxAttempts: app.restartPolicySwarm?.MaxAttempts != null ? String(app.restartPolicySwarm.MaxAttempts) : "",
  });
  const { redeploy, setRedeploy, saving, saved, error, save } = useDeploySave(app);
  const dirty = condition !== stored.condition || maxAttempts !== stored.maxAttempts;
  useDirtyGuard("Deploy", dirty);

  function onSave() {
    // Merge over any existing policy so Delay/Window set via Dokploy's advanced
    // UI survive. The schema is `.strict()`, so only known keys may be sent.
    const base: RestartPolicySwarm = { ...(app.restartPolicySwarm ?? {}) };
    if (condition) base.Condition = condition as RestartCondition;
    else delete base.Condition;
    if (maxAttempts !== "") base.MaxAttempts = Number(maxAttempts);
    else delete base.MaxAttempts;
    save({ restartPolicySwarm: Object.keys(base).length > 0 ? base : null }, () => keep({ condition, maxAttempts }));
  }

  return (
    <DeploySection
      title="Restart policy"
      hint="How Swarm reacts when a task exits. Applied on the next deploy."
    >
      <div className="grid grid-cols-2 gap-3">
        <Field label="Condition">
          <select
            value={condition}
            onChange={(e) => edit({ condition: e.target.value })}
            className={inputCls}
          >
            <option value="">Default (any)</option>
            <option value="none">None</option>
            <option value="on-failure">On failure</option>
            <option value="any">Any</option>
          </select>
        </Field>
        <Field label="Max attempts" hint="0 = unlimited">
          <input
            value={maxAttempts}
            onChange={(e) => edit({ maxAttempts: e.target.value.replace(/[^0-9]/g, "") })}
            inputMode="numeric"
            placeholder="unset"
            className={inputCls}
          />
        </Field>
      </div>
      <div className="flex items-center justify-between gap-2">
        <RedeployToggle checked={redeploy} onChange={setRedeploy} />
        <SaveRow
          saving={saving}
          saved={saved}
          error={error}
          disabled={!dirty || (redeploy && isServiceTransitioning(app.status, app.runtime, app))}
          onSave={onSave}
        />
      </div>
    </DeploySection>
  );
}

const healthCheckFields = (hc: HealthCheckSwarm | null | undefined) => ({
  cmd: decodeTest(hc?.Test),
  intervalSec: nsToSec(hc?.Interval),
  timeoutSec: nsToSec(hc?.Timeout),
  startSec: nsToSec(hc?.StartPeriod),
  retries: hc?.Retries != null ? String(hc.Retries) : "",
});

function HealthCheckForm({ app, onSaved }: { app: Application; onSaved: (healthCheck: HealthCheckSwarm | null) => void }) {
  const { values, stored, edit, keep } = useFormValues(healthCheckFields(app.healthCheckSwarm));
  const { cmd, intervalSec, timeoutSec, startSec, retries } = values;
  const { redeploy, setRedeploy, saving, saved, error, save } = useDeploySave(app);
  const dirty =
    cmd.trim() !== stored.cmd.trim() ||
    intervalSec !== stored.intervalSec ||
    timeoutSec !== stored.timeoutSec ||
    startSec !== stored.startSec ||
    retries !== stored.retries;
  useDirtyGuard("Deploy", dirty);

  const decimal = (v: string) => v.replace(/[^0-9.]/g, "");

  function onSave() {
    const next: HealthCheckSwarm = {};
    const c = cmd.trim();
    if (c) next.Test = ["CMD-SHELL", c];
    if (intervalSec !== "") next.Interval = secToNs(intervalSec);
    if (timeoutSec !== "") next.Timeout = secToNs(timeoutSec);
    if (startSec !== "") next.StartPeriod = secToNs(startSec);
    if (retries !== "") next.Retries = Number(retries);
    const healthCheckSwarm = Object.keys(next).length > 0 ? next : null;
    save({ healthCheckSwarm }, () => {
      keep(healthCheckFields(healthCheckSwarm));
      onSaved(healthCheckSwarm);
    });
  }

  return (
    <DeploySection
      title="Healthcheck"
      hint="Swarm runs this inside the container to gate traffic and rolling deploys. Applied on the next deploy."
    >
      <Field label="Test command" hint="wrapped as CMD-SHELL">
        <input
          value={cmd}
          onChange={(e) => edit({ cmd: e.target.value })}
          placeholder="curl -f http://localhost:3000/health"
          className={inputCls}
        />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Interval (s)">
          <input
            value={intervalSec}
            onChange={(e) => edit({ intervalSec: decimal(e.target.value) })}
            inputMode="decimal"
            placeholder="unset"
            className={inputCls}
          />
        </Field>
        <Field label="Timeout (s)">
          <input
            value={timeoutSec}
            onChange={(e) => edit({ timeoutSec: decimal(e.target.value) })}
            inputMode="decimal"
            placeholder="unset"
            className={inputCls}
          />
        </Field>
        <Field label="Start period (s)">
          <input
            value={startSec}
            onChange={(e) => edit({ startSec: decimal(e.target.value) })}
            inputMode="decimal"
            placeholder="unset"
            className={inputCls}
          />
        </Field>
        <Field label="Retries">
          <input
            value={retries}
            onChange={(e) => edit({ retries: e.target.value.replace(/[^0-9]/g, "") })}
            inputMode="numeric"
            placeholder="unset"
            className={inputCls}
          />
        </Field>
      </div>
      <div className="flex items-center justify-between gap-2">
        <RedeployToggle checked={redeploy} onChange={setRedeploy} />
        <SaveRow
          saving={saving}
          saved={saved}
          error={error}
          disabled={!dirty || (redeploy && isServiceTransitioning(app.status, app.runtime, app))}
          onSave={onSave}
        />
      </div>
    </DeploySection>
  );
}

export function AppDeployTab({ app }: { app: Application }) {
  return (
    <div className="space-y-4">
      <p className="text-xs text-[var(--color-fg-muted)]">
        Runtime settings for the Docker Swarm service. Each card saves
        independently; toggle{" "}
        <span className="font-medium">Redeploy now</span> to apply immediately,
        otherwise changes take effect on the next deploy.
      </p>
      <ReplicasForm app={app} />
      <RestartPolicyForm app={app} />
      <AppCommandEditor key={app.id} app={app} healthcheck />
    </div>
  );
}

export function AppSettingsTab({ app, onClose }: { app: Application; onClose: () => void }) {
  const { values: { name }, stored, edit, keep } = useFormValues({ name: app.name });
  const [saving, startSave] = useTransition();
  const [saved, flashSaved] = useSavedFlash();
  const [saveError, setSaveError] = useState<string | null>(null);

  const dirty = name.trim() !== stored.name.trim();
  useDirtyGuard("Settings", dirty);

  function save() {
    setSaveError(null);
    startSave(async () => {
      const res = await updateApplicationAction(app.id, { name: name.trim() });
      if (res.ok) {
        keep({ name: name.trim() });
        flashSaved();
      } else setSaveError(res.error);
    });
  }

  return (
    <div className="space-y-5">
      {isGitSource(app.sourceType) && <DeployTriggerSettings key={app.id} service={app} />}
      <ServiceCronSettings key={`ServiceCronSettings:${app.id}`} app={app} />
      {app.serverId === null && <HealthCheckSettings key={`HealthCheckSettings:${app.id}`} service={app} />}
      <div className="space-y-3">
        <Field label="Name">
          <input value={name} onChange={(e) => edit({ name: e.target.value })} className={inputCls} />
        </Field>
        <SaveRow saving={saving} saved={saved} error={saveError} disabled={!dirty} onSave={save} />
      </div>

      <ResourceSettings key={`ResourceSettings:${app.id}`} service={app} />

      <Info label="App name" value={app.appName} mono />

      <DangerZone
        service={app}
        message="Destroying removes the application and its container."
        onDeleted={onClose}
      />
    </div>
  );
}

// --- schedules --------------------------------------------------------------

function scheduleRunDisabledReason(runtime: Application["runtime"]): string | null {
  return runtime && (runtime.total === 0 || runtime.running === 0) ? "Start the service first" : null;
}

export function SchedulesTab({ app }: { app: Application }) {
  const [schedules, setSchedules] = useState<Schedule[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, startLoad] = useTransition();
  const runDisabledReason = scheduleRunDisabledReason(app.runtime);

  const reload = useCallback(() => {
    startLoad(async () => {
      const res = await listSchedulesAction(app.id);
      if (res.ok) {
        setSchedules(res.schedules);
        setLoadError(null);
      } else {
        setLoadError(res.error);
      }
    });
  }, [app.id]);

  useEffect(() => reload(), [reload]);

  return (
    <div className="space-y-5">
      <p className="text-xs text-[var(--color-fg-muted)]">
        Cron jobs run a command inside this app&apos;s container on a schedule (times are UTC). The
        container must be running when the job fires.
      </p>

      <CreateScheduleForm applicationId={app.id} onCreated={reload} />

      <div className="space-y-2">
        {schedules === null ? (
          <div className="flex items-center gap-2 text-xs text-[var(--color-fg-subtle)]">
            <Loader2 className="size-4 animate-spin" /> loading schedules…
          </div>
        ) : loadError ? (
          <p role="alert" className="text-xs text-[var(--color-danger)]">{loadError}</p>
        ) : schedules.length === 0 ? (
          <p className="text-xs text-[var(--color-fg-subtle)]">No schedules yet.</p>
        ) : (
          schedules.map((s) => (
            <ScheduleRow key={s.scheduleId} schedule={s} onChanged={reload} runDisabledReason={runDisabledReason} />
          ))
        )}
      </div>
      {loading && schedules !== null && (
        <div className="flex items-center gap-1.5 text-[10px] text-[var(--color-fg-subtle)]">
          <Loader2 className="size-3 animate-spin" /> refreshing…
        </div>
      )}
    </div>
  );
}

const CRON_PLACEHOLDER = "0 3 * * *";

function CreateScheduleForm({
  applicationId,
  onCreated,
}: {
  applicationId: string;
  onCreated: () => void;
}) {
  const [name, setName] = useState("");
  const [cron, setCron] = useState("");
  const [command, setCommand] = useState("");
  const [shell, setShell] = useState<"bash" | "sh">("bash");
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const cronErrorId = useId();
  const cronError = cron.trim() ? validateCron(cron) : null;

  const valid = name.trim() && cron.trim() && command.trim();

  function create() {
    if (!valid || cronError) return;
    setError(null);
    start(async () => {
      const res = await createScheduleAction({
        applicationId,
        name: name.trim(),
        cronExpression: cron.trim(),
        command: command.trim(),
        shellType: shell,
      });
      if (res.ok) {
        setName("");
        setCron("");
        setCommand("");
        setShell("bash");
        onCreated();
      } else {
        setError(res.error);
      }
    });
  }

  return (
    <div className="space-y-3 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
      <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--color-fg-muted)]">
        <Plus className="size-3.5" /> New schedule
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Name">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="nightly-backup"
            className={inputCls}
          />
        </Field>
        <Field label="Cron expression" hint="[sec] min hour dom mon dow">
          <input
            value={cron}
            onChange={(e) => setCron(e.target.value)}
            placeholder={CRON_PLACEHOLDER}
            aria-invalid={Boolean(cronError)}
            aria-describedby={cronError ? cronErrorId : undefined}
            className={cn(inputCls, "font-mono")}
          />
          {cronError && <p id={cronErrorId} role="alert" className="mt-1 text-xs text-[var(--color-danger)]">{cronError}</p>}
        </Field>
      </div>
      <Field label="Command">
        <input
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          placeholder="node scripts/cleanup.js"
          className={cn(inputCls, "font-mono")}
        />
      </Field>
      <div className="flex items-end justify-between gap-3">
        <div className="w-28">
          <Field label="Shell">
            <select
              value={shell}
              onChange={(e) => setShell(e.target.value as "bash" | "sh")}
              className={inputCls}
            >
              <option value="bash">bash</option>
              <option value="sh">sh</option>
            </select>
          </Field>
        </div>
        <button
          onClick={create}
          disabled={pending || !valid}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--color-brand-strong)] px-3 py-2 text-xs font-semibold text-white hover:bg-[var(--color-brand-deep)] disabled:opacity-40"
        >
          {pending ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
          Create
        </button>
      </div>
      {error && <p role="alert" className="text-xs text-[var(--color-danger)]">{error}</p>}
    </div>
  );
}

function ScheduleExecutionHistory({ scheduleId, refreshKey }: { scheduleId: string; refreshKey: number }) {
  const [executions, setExecutions] = useState<ScheduleExecution[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, start] = useTransition();

  const reload = useCallback(() => {
    start(async () => {
      try {
        const res = await listScheduleExecutionsAction(scheduleId);
        if (res.ok) {
          setExecutions([...res.executions].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
          setError(null);
        } else {
          setError(res.error);
        }
      } catch {
        setError("Could not load execution history. Refresh to try again.");
      }
    });
  }, [scheduleId]);

  useEffect(() => reload(), [reload, refreshKey]);

  return (
    <div className="mt-3 space-y-2 border-t border-[var(--color-border)] pt-3">
      <div className="flex items-center justify-between gap-2 text-xs text-[var(--color-fg-muted)]">
        <p>Execution history (newest first)</p>
        <button onClick={reload} disabled={loading} className="hover:text-[var(--color-fg)] disabled:opacity-40">
          {loading ? "Refreshing…" : "Refresh history"}
        </button>
      </div>
      {error && <p role="alert" className="text-xs text-[var(--color-danger)]">{error}</p>}
      {!error && executions?.length === 0 && (
        <p className="text-xs text-[var(--color-fg-subtle)]">No executions yet.</p>
      )}
      {executions?.map((execution) => (
        <div key={execution.deploymentId} className="flex items-center justify-between gap-3 text-xs">
          <span className="text-[var(--color-fg-subtle)]">
            {execution.createdAt ? new Date(execution.createdAt).toLocaleString() : "—"}
          </span>
          <span className={cn("capitalize", execution.status === "error" ? "text-[var(--color-danger)]" : "text-[var(--color-fg-muted)]")}>
            {execution.status}
          </span>
        </div>
      ))}
    </div>
  );
}

function ScheduleRow({ schedule, onChanged, runDisabledReason }: {
  schedule: Schedule;
  onChanged: () => void;
  runDisabledReason: string | null;
}) {
  const [editing, setEditing] = useState(false);
  const [busy, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [runMessage, setRunMessage] = useState<string | null>(null);
  const [historyRefresh, setHistoryRefresh] = useState<number | null>(null);

  // Draft fields, initialized from the schedule; reset when the row collapses.
  const [name, setName] = useState(schedule.name);
  const [cron, setCron] = useState(schedule.cronExpression);
  const [command, setCommand] = useState(schedule.command);
  const [shell, setShell] = useState(schedule.shellType);
  const cronErrorId = useId();
  const cronError = validateCron(cron);

  function openEdit() {
    setName(schedule.name);
    setCron(schedule.cronExpression);
    setCommand(schedule.command);
    setShell(schedule.shellType);
    setError(null);
    setRunMessage(null);
    setEditing(true);
  }

  // update reuses Dokploy's create schema, so every field is resent each time.
  function runUpdate(patch: { enabled?: boolean }, after?: () => void) {
    const toggling = patch.enabled !== undefined;
    const cronExpression = toggling ? schedule.cronExpression : cron.trim();
    if (validateCron(cronExpression)) {
      if (toggling) openEdit();
      return;
    }
    setError(null);
    setRunMessage(null);
    start(async () => {
      const res = await updateScheduleAction(schedule.scheduleId, {
        name: toggling ? schedule.name : name.trim(),
        cronExpression,
        command: toggling ? schedule.command : command.trim(),
        shellType: toggling ? schedule.shellType : shell,
        enabled: patch.enabled ?? schedule.enabled,
      });
      if (res.ok) after?.();
      else setError(res.error);
    });
  }

  function act(fn: () => Promise<{ ok: true } | { ok: false; error: string }>) {
    setError(null);
    setRunMessage(null);
    start(async () => {
      const res = await fn();
      if (res.ok) onChanged();
      else setError(res.error);
    });
  }

  function runNow() {
    if (busy || runDisabledReason) return;
    setError(null);
    setRunMessage(null);
    start(async () => {
      try {
        const res = await runScheduleAction(schedule.scheduleId);
        if (res.ok) setRunMessage(res.message);
        else setError(res.error);
      } catch {
        setError("Could not confirm the run. Check execution history before retrying.");
      }
      // Failed commands also produce deployments; refresh after every attempt.
      setHistoryRefresh((v) => (v ?? 0) + 1);
    });
  }

  return (
    <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2.5">
      <div className="flex items-center gap-2.5">
        <Clock
          className={cn(
            "size-3.5 shrink-0",
            schedule.enabled ? "text-[var(--color-brand)]" : "text-[var(--color-idle)]"
          )}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm">{schedule.name}</span>
            <code className="shrink-0 rounded bg-[var(--color-bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-fg-muted)]">
              {schedule.cronExpression}
            </code>
            {!schedule.enabled && (
              <span className="shrink-0 text-[10px] text-[var(--color-fg-subtle)]">disabled</span>
            )}
          </div>
          <code className="mt-0.5 block truncate font-mono text-[11px] text-[var(--color-fg-subtle)]">
            {schedule.shellType} -c {schedule.command}
          </code>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <span title={runDisabledReason ?? undefined}>
            <IconBtn title={runDisabledReason ?? "Run now"} onClick={runNow} disabled={busy || !!runDisabledReason}>
              {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
            </IconBtn>
          </span>
          <IconBtn
            title={schedule.enabled ? "Disable" : "Enable"}
            onClick={() => runUpdate({ enabled: !schedule.enabled }, onChanged)}
            disabled={busy}
          >
            <Power className={cn("size-3.5", schedule.enabled && "text-[var(--color-ok)]")} />
          </IconBtn>
          <IconBtn title="Edit" ariaExpanded={editing} onClick={() => (editing ? setEditing(false) : openEdit())} disabled={busy}>
            <Pencil className="size-3.5" />
          </IconBtn>
          <IconBtn
            title="Delete"
            onClick={() => {
              if (confirm(`Delete schedule "${schedule.name}"?`))
                act(() => deleteScheduleAction(schedule.scheduleId));
            }}
            disabled={busy}
          >
            <Trash2 className="size-3.5 text-[var(--color-danger)]" />
          </IconBtn>
        </div>
      </div>

      {editing && (
        <div className="mt-3 space-y-3 border-t border-[var(--color-border)] pt-3">
          <div className="grid grid-cols-2 gap-3">
            <Field label="Name">
              <input value={name} onChange={(e) => setName(e.target.value)} className={inputCls} />
            </Field>
            <Field label="Cron expression">
              <input
                value={cron}
                onChange={(e) => setCron(e.target.value)}
                aria-invalid={Boolean(cronError)}
                aria-describedby={cronError ? cronErrorId : undefined}
                className={cn(inputCls, "font-mono")}
              />
              {cronError && <p id={cronErrorId} role="alert" className="mt-1 text-xs text-[var(--color-danger)]">{cronError}</p>}
            </Field>
          </div>
          <Field label="Command">
            <input
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              className={cn(inputCls, "font-mono")}
            />
          </Field>
          <div className="flex items-end justify-between gap-3">
            <div className="w-28">
              <Field label="Shell">
                <select
                  value={shell}
                  onChange={(e) => setShell(e.target.value as "bash" | "sh")}
                  className={inputCls}
                >
                  <option value="bash">bash</option>
                  <option value="sh">sh</option>
                </select>
              </Field>
            </div>
            <SaveRow
              saving={busy}
              saved={false}
              error={null}
              disabled={!name.trim() || !cron.trim() || !command.trim()}
              onSave={() => runUpdate({}, () => {
                setEditing(false);
                onChanged();
              })}
            />
          </div>
        </div>
      )}

      {error && <p role="alert" className="mt-2 text-xs text-[var(--color-danger)]">{error}</p>}
      {runMessage && <p role="status" className="mt-2 text-xs text-[var(--color-ok)]">{runMessage}</p>}
      {historyRefresh === null ? (
        <button onClick={() => setHistoryRefresh(0)} className="mt-2 text-xs text-[var(--color-fg-muted)] hover:text-[var(--color-fg)]">
          View execution history
        </button>
      ) : (
        <ScheduleExecutionHistory scheduleId={schedule.scheduleId} refreshKey={historyRefresh} />
      )}
    </div>
  );
}

function IconBtn({
  children,
  title,
  onClick,
  disabled,
  ariaExpanded,
}: {
  children: React.ReactNode;
  title: string;
  onClick: () => void;
  disabled?: boolean;
  ariaExpanded?: boolean;
}) {
  return (
    <button
      title={title}
      aria-label={title}
      aria-expanded={ariaExpanded}
      onClick={onClick}
      disabled={disabled}
      className="flex shrink-0 items-center justify-center rounded-md p-1.5 text-[var(--color-fg-subtle)] hover:bg-[var(--color-bg-elevated)] hover:text-[var(--color-fg)] disabled:opacity-40"
    >
      {children}
    </button>
  );
}
