"use client";

import { useEffect, useState } from "react";
import { Globe, ExternalLink, Plus, Loader2 } from "lucide-react";
import type { ComposeService } from "@/agent/lib/dokploy";
import { appUrl } from "@/agent/lib/app-url";
import { isGitSource } from "@/agent/lib/deploy-triggers";
import { DeployTriggerSettings } from "./DeployTriggerSettings";
import { DomainHttpsToggle, useDomainHttps } from "@/agent/components/service/DomainHttpsToggle";
import { validatePort } from "@/agent/lib/validation";
import { DomainStatus } from "@/agent/components/service/DomainStatus";
import { AutoDomainNotice } from "@/agent/components/service/AutoDomainNotice";
import { validateComposeFile } from "@/agent/lib/compose-validation";
import { getPortWarnings, parseComposePorts } from "@/agent/lib/port-conflicts";
import { PortConflictWarning, type PortConflictProps } from "@/agent/components/service/PortConflictWarning";
import { useDirtyGuard } from "@/agent/components/DirtyGuard";
import { hasDirtyFields } from "@/agent/lib/dirty-guard";
import { loadClientSecret } from "@/agent/lib/client-secret-loader";
import { isServiceTransitioning } from "@/agent/lib/service-meta";
import {
  composeLifecycleAction,
  saveComposeFileAction,
  loadComposeFileAction,
  createComposeDomainAction,
  generateComposeDomainAction,
} from "@/agent/lib/client-actions";
import {
  inputCls,
  Field,
  Info,
  LifecycleButtons,
  SaveRow,
  DangerZone,
  PublicUrlBar,
  GenerateUrlBtn,
  useLifecycle,
  useSavedFlash,
} from "@/agent/components/service/primitives";
import { useWork } from "@/agent/components/use-work";

const useComposeLifecycle = (c: ComposeService) =>
  useLifecycle((action) => composeLifecycleAction(c.id, action));

export function ComposeOverviewTab({ compose }: { compose: ComposeService }) {
  const { pending, error, run } = useComposeLifecycle(compose);
  return (
    <div className="space-y-5">
      <AutoDomainNotice key={compose.id} quiet />
      <PublicUrlBar domains={compose.domains} status={compose.status} runtime={compose.runtime} service={compose} />
      <LifecycleButtons status={compose.status} runtime={compose.runtime} service={compose} pending={pending} error={error} run={run} />
      <p className="text-xs text-[var(--color-fg-muted)]">
        A compose file describes this app and all its parts. You can change it under Compose, then deploy.
      </p>
      <div className="grid grid-cols-2 gap-3">
        <Info label="Type" value={compose.composeType ?? "docker-compose"} />
        <Info label="App name" value={compose.appName} mono />
      </div>
    </div>
  );
}

export function ComposeEditorTab({ compose, services, onSelectService }: PortConflictProps & { compose: ComposeService }) {
  const [value, setValue] = useState("");
  const [baseline, setBaseline] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => loadClientSecret(
    () => loadComposeFileAction(compose.id),
    (res) => {
      if (res.ok) {
        setValue(res.composeFile);
        setBaseline(res.composeFile);
      } else {
        setLoadError("Could not load compose file.");
      }
    },
    () => setLoadError("Could not load compose file."),
  ), [compose.id]);
  const [pending, start] = useWork();
  const [saved, flashSaved] = useSavedFlash();
  const [error, setError] = useState<string | null>(null);
  const dirty = baseline !== null && loadError === null && value !== baseline;
  useDirtyGuard("Compose", dirty && !pending);
  const warnings = getPortWarnings(services, compose.id, parseComposePorts(value));

  function save(redeploy: boolean) {
    if (baseline === null || loadError) return;
    if (redeploy && isServiceTransitioning(compose.status, compose.runtime, compose)) return;
    setError(null);
    const issue = validateComposeFile(value, redeploy);
    if (redeploy && issue) {
      setError(issue);
      return;
    }
    start(async () => {
      const res = await saveComposeFileAction(compose.id, value, redeploy, baseline);
      if (res.ok) {
        setBaseline(value);
        if (issue) setError(`Saved as draft. ${issue} Fix the YAML before deploying.`);
        else flashSaved();
      } else setError(res.error);
    });
  }

  if (loadError) {
    return <p role="alert" className="text-xs text-[var(--color-danger)]">{loadError}</p>;
  }
  if (baseline === null) {
    return <p role="status" className="text-xs text-[var(--color-fg-muted)]">Loading compose file…</p>;
  }

  return (
    <div className="flex h-full flex-col">
      <p className="mb-3 text-xs text-[var(--color-fg-muted)]">docker-compose.yml</p>
      <textarea
        value={value}
        onChange={(e) => setValue(e.target.value)}
        spellCheck={false}
        aria-label="docker-compose.yml contents"
        className="min-h-72 flex-1 resize-none rounded-lg border border-[var(--color-border-control)] bg-[var(--color-code-bg)] p-3 font-mono text-xs leading-relaxed text-[var(--color-fg)] outline-none focus:border-[var(--color-brand)] focus-visible:ring-2 focus-visible:ring-[var(--color-brand)]/50"
      />
      <div className="mt-3">
        <PortConflictWarning warnings={warnings} onSelectService={onSelectService} />
      </div>
      <div className="mt-3 flex items-center justify-end gap-2">
        <button
          onClick={() => save(false)}
          disabled={pending || !dirty}
          className="rounded-lg border border-[var(--color-border-strong)] px-3 py-2 text-xs font-medium text-[var(--color-fg-muted)] hover:bg-[var(--color-surface)] hover:text-[var(--color-fg)] disabled:opacity-40"
        >
          {warnings.length ? "Save anyway" : "Save"}
        </button>
        <SaveRow saving={pending} disabled={isServiceTransitioning(compose.status, compose.runtime, compose)} saved={saved && !error} error={error} onSave={() => save(true)} label={warnings.length ? "Save anyway & deploy" : "Save & deploy"} />
      </div>
    </div>
  );
}

export function ComposeDomainsTab({ compose }: { compose: ComposeService }) {
  const services = compose.serviceNames ?? [];
  const [serviceName, setServiceName] = useState(services[0] ?? "");
  const [host, setHost] = useState("");
  const httpsOptions = useDomainHttps(host);
  const [port, setPort] = useState("80");
  const [defaults, setDefaults] = useState({ serviceName, port });
  const [adding, startAdding] = useWork();
  const [generating, startGenerating] = useWork();
  const pending = adding || generating;
  const [error, setError] = useState<string | null>(null);
  const [generated, setGenerated] = useState<string | null>(null);
  useDirtyGuard("Domains", !adding && hasDirtyFields({ host, serviceName, port }, { host: "", ...defaults }));

  function add() {
    if (!host.trim() || !serviceName.trim()) return;
    const validationError = validatePort(port);
    setError(validationError);
    setGenerated(null);
    if (validationError) return;
    startAdding(async () => {
      const res = await createComposeDomainAction(
        compose.id,
        serviceName,
        host,
        Number(port),
        httpsOptions.https
      );
      if (res.ok) {
        // What was typed for the next one in the meantime stays.
        setHost((now) => (now === host ? "" : now));
        setDefaults({ serviceName, port });
      } else setError(res.error);
    });
  }

  // Attach a random routable host to the selected service, on the current port.
  function generate() {
    if (!serviceName.trim()) return;
    const validationError = validatePort(port);
    setError(validationError);
    setGenerated(null);
    if (validationError) return;
    startGenerating(async () => {
      const res = await generateComposeDomainAction(
        compose.id,
        serviceName,
        serviceName,
        Number(port)
      );
      if (res.ok) {
        setGenerated(res.host);
        setDefaults({ serviceName, port });
      } else setError(res.error);
    });
  }

  return (
    <div className="space-y-4">
      <AutoDomainNotice key={compose.id} />
      <p className="text-xs text-[var(--color-fg-muted)]">
        Here one part of this app gets an address. A domain of your own has to point at this
        computer: you set its DNS where you bought it.
      </p>

      {compose.domains.length > 0 ? (
        <div className="space-y-2">
          {compose.domains.map((d) => (
            <div
              key={d.domainId}
              className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)]"
            >
              <a
                href={appUrl(d)}
                target="_blank"
                rel="noreferrer"
                className="flex min-w-0 items-center gap-2 rounded-lg px-3 py-2 text-sm hover:bg-[var(--color-surface-hover)]"
              >
                <Globe className="size-3.5 shrink-0 text-[var(--color-brand)]" />
                <span className="min-w-0 flex-1 truncate">{d.host}</span>
                {d.serviceName && (
                  <span className="max-w-24 truncate text-xs text-[var(--color-fg-subtle)]" title={d.serviceName}>→ {d.serviceName}</span>
                )}
                {d.port && <span className="text-xs text-[var(--color-fg-subtle)]">:{d.port}</span>}
                <ExternalLink className="size-3 shrink-0 text-[var(--color-fg-subtle)]" />
              </a>
              <DomainStatus serviceType="compose" serviceId={compose.id} domainId={d.domainId} host={d.host} https={d.https} path={d.path} off={d.off} />
            </div>
          ))}
        </div>
      ) : (
        <p className="text-xs text-[var(--color-fg-subtle)]">No domains attached.</p>
      )}

      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 w-32">
          <Field label="Service" hint="in this stack">
            <input
              value={serviceName}
              onChange={(e) => setServiceName(e.target.value)}
              placeholder="web"
              list="compose-services"
              className={inputCls}
            />
            <datalist id="compose-services">
              {services.map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
          </Field>
        </div>
        <div className="min-w-40 flex-1">
          <Field label="Host">
            <input
              value={host}
              onChange={(e) => setHost(e.target.value)}
              placeholder="app.example.com"
              className={inputCls}
            />
          </Field>
        </div>
        <div className="w-16">
          <Field label="Port">
            <input
              value={port}
              onChange={(e) => setPort(e.target.value)}
              inputMode="numeric"
              className={inputCls}
            />
          </Field>
        </div>
        <GenerateUrlBtn pending={pending} disabled={!serviceName.trim()} onClick={generate} />
        <button
          onClick={add}
          disabled={pending || !host.trim() || !serviceName.trim()}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--color-brand-strong)] px-3 py-2 text-xs font-semibold text-white hover:bg-[var(--color-brand-deep)] disabled:opacity-40"
        >
          {pending ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
          Add
        </button>
      </div>
      <DomainHttpsToggle {...httpsOptions} />
      {generated && (
        <p role="status" className="break-words text-xs text-[var(--color-ok)]">
          {serviceName} has a new address: {generated}. It is in the list above.
        </p>
      )}
      {error && <p role="alert" className="text-xs text-[var(--color-danger)]">{error}</p>}
    </div>
  );
}

export function ComposeSettingsTab({
  compose,
  onClose,
}: {
  compose: ComposeService;
  onClose: () => void;
}) {
  return (
    <div className="space-y-5">
      {isGitSource(compose.sourceType) && <DeployTriggerSettings key={compose.id} service={compose} />}
      <Info label="App name" value={compose.appName} mono />
      <Info
        label="Created"
        value={compose.createdAt ? new Date(compose.createdAt).toLocaleString() : "—"}
      />
      <section className="space-y-2">
        <h3 className="text-sm font-semibold">Resources</h3>
        <p className="text-xs text-[var(--color-fg-muted)]">
          Compose limits and reservations live in <code className="font-mono">deploy.resources</code>
          {" "}in the compose file. Edit them in the Compose tab.
        </p>
      </section>
      <DangerZone
        service={compose}
        message="This removes the app with all its parts and settings."
        onDeleted={onClose}
      />
    </div>
  );
}
