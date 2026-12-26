"use client";

import { useMemo, useState } from "react";
import { refreshWorkspace } from "@/lib/workspace-refresh";
import { Copy, Download, Loader2, RefreshCw } from "lucide-react";
import { useDirtyGuard } from "@/components/DirtyGuard";
import { Field, inputCls } from "@/components/service/primitives";
import { apiFetch } from "@/lib/api-client";
import {
  CONFIG_FILES, MAX_CONFIG_BYTES, dashboardConfig, isConfigFileName, parseConfigFile, resolveConfig, serializeConfig,
  type ConfigFileName, type ParsedConfig, type RepoConfig,
} from "@/lib/config-as-code";
import { fetchPublicRepoConfig } from "@/lib/config-as-code-fetch";
import { configPlan, type LiveConfig } from "@/lib/config-as-code-plan";
import type { Application, ComposeService, Database } from "@/lib/dokploy";

const button = "inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--color-border-strong)] px-3 py-2 text-xs font-medium hover:bg-[var(--color-surface-hover)] disabled:opacity-40";
const muted = "text-xs text-[var(--color-fg-muted)]";
const modes = ["Export", "Import", "GitHub"] as const;

function download(file: ConfigFileName, text: string) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([text], { type: file.endsWith(".json") ? "application/json" : "application/toml" }));
  link.download = file;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

async function configRequest(applicationId: string, body: Record<string, unknown>) {
  return apiFetch("/api/services/config", {
    method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ applicationId, ...body }),
  });
}

export function ConfigAsCodePanel({ app, onCommandChange }: { app: Application; onCommandChange?: () => void }) {
  const [mode, setMode] = useState<typeof modes[number]>("Export");
  const [live, setLive] = useState<LiveConfig | null>(null);
  const [file, setFile] = useState<ConfigFileName>("switchyard.toml");
  const [text, setText] = useState("");
  const [repoUrl, setRepoUrl] = useState(
    app.gitUrl ?? (app.sourceType === "github" && app.repository
      ? `https://github.com/${app.repository}` : "")
  );
  const [branch, setBranch] = useState(app.branch ?? "main");
  const [repo, setRepo] = useState<ParsedConfig | null>(null);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pasted = useMemo(() => text.trim() ? parseConfigFile(file, text) : null, [file, text]);
  const parsed = mode === "Import" ? pasted : mode === "GitHub" ? repo : null;
  const valid = parsed && parsed.errors.length === 0 ? parsed : null;
  const plan = live && valid ? configPlan(live, valid.config) : null;
  const resolved = mode === "GitHub" && valid ? resolveConfig(live?.config ?? {}, valid) : null;
  useDirtyGuard("Config as code", Boolean(pasted && (!live || pasted.errors.length || configPlan(live, pasted.config).apply.size)));

  function clearFeedback() {
    setMessage(null);
    setError(null);
  }

  async function run(action: () => Promise<void>) {
    clearFeedback();
    setLoading(true);
    try {
      await action();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not complete this config operation.");
    } finally {
      setLoading(false);
    }
  }

  async function readLive() {
    // Workspace props omit secret-bearing commands. Load only on explicit disclosure.
    setLive(null);
    const response = await configRequest(app.id, { action: "read" });
    setLive(await response.json());
  }

  async function upload(input: File) {
    if (input.size > MAX_CONFIG_BYTES) throw new Error("Config files must be no larger than 64 KiB.");
    if (!isConfigFileName(input.name)) throw new Error(`Choose a file named ${CONFIG_FILES.join(", ")}.`);
    const contents = new TextDecoder("utf-8", { fatal: true }).decode(await input.arrayBuffer());
    setFile(input.name);
    setText(contents);
  }

  async function preview() {
    setRepo(null);
    const result = await fetchPublicRepoConfig(repoUrl.trim(), branch.trim());
    setRepo(result);
    if (!result) setMessage("No Switchyard or Railway config found at this repository root and branch.");
  }

  async function apply() {
    if (!valid || !live || !plan?.apply.size || plan.error) return;
    try {
      await configRequest(app.id, {
        action: "apply", version: live.version, file: valid.file,
        text: mode === "Import" ? text : serializeConfig(valid.config, valid.file),
      });
      setMessage("Supported settings saved. Deploy when ready to pick up build and runtime changes.");
      await readLive();
    } finally {
      if (plan.apply.has("deploy.startCommand")) onCommandChange?.();
      void refreshWorkspace();
    }
  }

  return (
    <details className="rounded-lg border border-[var(--color-border)] p-3" onToggle={event => {
      if (event.currentTarget.open && !loading) void run(readLive);
    }}>
      <summary className="cursor-pointer text-sm font-semibold">Config as code</summary>
      <section aria-label="Config as code" className="mt-3 space-y-3">
        <div className="flex flex-wrap items-center gap-1">
          {modes.map(name => (
            <button key={name} type="button" disabled={loading} aria-pressed={mode === name}
              className="rounded-md px-3 py-1.5 text-xs font-medium text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)] aria-pressed:bg-[var(--color-surface)] aria-pressed:text-[var(--color-fg)]"
              onClick={() => { setMode(name); clearFeedback(); }}>{name}</button>
          ))}
          <button type="button" className={`${button} ml-auto`} onClick={() => void run(readLive)} disabled={loading}>
            {loading ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
            Refresh live settings
          </button>
        </div>
        {mode !== "GitHub" && (
          <ConfigFileControls file={file} onFile={name => { setFile(name); clearFeedback(); }}
            disabled={loading} config={mode === "Export" ? live?.config : undefined} />
        )}
        {mode === "Export" && live && (
          <p className={muted}>Includes supported build and deploy settings. Check commands for inline secrets before sharing.</p>
        )}
        {mode === "Import" && (
          <>
            <input type="file" accept=".json,.toml" aria-label="Upload config file" disabled={loading}
              className={`w-full ${muted} file:mr-2 file:cursor-pointer file:text-[var(--color-fg)]`}
              onChange={e => {
                const input = e.target.files?.[0];
                e.target.value = "";
                if (input) void run(() => upload(input));
              }} />
            <textarea rows={6} className={`${inputCls} font-mono text-xs`} spellCheck={false}
              value={text} aria-label="Paste config" placeholder={`Paste ${file} to compare with live settings`}
              disabled={loading} onChange={e => { setText(e.target.value); clearFeedback(); }} />
          </>
        )}
        {mode === "GitHub" && (
          <>
            <Field label="Public GitHub repository">
              <input aria-label="Config repository URL" value={repoUrl} disabled={loading}
                onChange={e => { setRepoUrl(e.target.value); setRepo(null); clearFeedback(); }}
                placeholder="https://github.com/owner/repo" className={inputCls} />
            </Field>
            <Field label="Branch or commit">
              <input aria-label="Config branch or commit" value={branch} disabled={loading}
                onChange={e => { setBranch(e.target.value); setRepo(null); clearFeedback(); }} className={inputCls} />
            </Field>
            <button type="button" onClick={() => void run(preview)} className={button}
              disabled={loading || !repoUrl.trim() || !branch.trim()}>Preview config</button>
            {repo && <p className={muted}>Read from {repo.file}</p>}
            {resolved && (
              <details className={muted}>
                <summary className="cursor-pointer">Preview merged settings and sources</summary>
                {Object.entries(resolved.config).flatMap(([section, values]) => Object.entries(values).map(([key, value]) => {
                  const path = `${section}.${key}`;
                  return <p key={path} className="mt-2 break-all"><code>{path} = {JSON.stringify(value)}</code> · {resolved.sources[path]}</p>;
                }))}
              </details>
            )}
          </>
        )}
        {error && <p role="alert" className="text-xs text-[var(--color-danger)]">{error}</p>}
        {message && <p role="status" className={muted}>{message}</p>}
        {!live && !loading && !error && <p className={muted}>Refresh live settings to export or compare.</p>}
        {live?.cronCommandChanged && <p className={muted}>The scheduled command differs from the start command. Check the schedule before importing.</p>}
        {live?.cronIssue && <p className={muted}>Cron omitted. {live.cronIssue}</p>}
        {live?.customProbe && <p className={muted}>The custom health command stays in Deploy.</p>}
        {parsed?.errors.map((item, i) => <p key={i} role="alert" className="text-xs text-[var(--color-danger)]">{item}</p>)}
        {parsed?.warnings.map((item, i) => <p key={i} className={muted}>{item}</p>)}
        {plan && live && (
          <div className="space-y-2 text-xs" aria-live="polite">
            {plan.changes.length === 0 && <p className={muted}>No changes to known settings.</p>}
            {plan.changes.map(change => (
              <div key={change.path} className="space-y-1 rounded-md bg-[var(--color-surface)] p-2">
                <p className="font-medium">{change.path}</p>
                <p className="break-all font-mono text-[var(--color-fg-muted)]">− {JSON.stringify(change.before) ?? "unset"}</p>
                <p className="break-all font-mono">+ {JSON.stringify(change.after)}</p>
                {change.skipped && <p className={muted}>Preview only. {change.skipped}</p>}
              </div>
            ))}
            {plan.apply.has("deploy.healthcheckPath") && (
              <p className={muted}>Swarm will use curl inside the container on port {live.port}. Continuous probes are configured in Settings.</p>
            )}
            {plan.cron && (
              <p className={muted}>Dokploy will schedule a copy of the start command via sh in the running container. The UTC schedule updates immediately.</p>
            )}
            {plan.error && <p role="alert" className="text-[var(--color-danger)]">{plan.error}</p>}
            {plan.apply.size > 0 && (
              <>
                <p className={muted}>Review commands before applying. Omitted fields stay unchanged. This saves settings without deploying.</p>
                <button type="button" className={button} disabled={loading || Boolean(plan.error)}
                  onClick={() => void run(apply)}>Apply {plan.apply.size} {plan.apply.size === 1 ? "change" : "changes"}</button>
              </>
            )}
          </div>
        )}
      </section>
    </details>
  );
}

function ConfigFileControls({ file, onFile, config, disabled }: {
  file: ConfigFileName; onFile: (name: ConfigFileName) => void; config?: RepoConfig; disabled?: boolean;
}) {
  const [notice, setNotice] = useState("");
  const text = config && serializeConfig(config, file);
  async function copy() {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setNotice("Config copied.");
    } catch {
      setNotice("Clipboard unavailable. Copy the text above or download the file.");
    }
  }
  return (
    <>
      <select className={inputCls} aria-label="Config filename" value={file} disabled={disabled} onChange={e => {
        if (isConfigFileName(e.target.value)) onFile(e.target.value);
        setNotice("");
      }}>
        {CONFIG_FILES.map(name => <option key={name}>{name}</option>)}
      </select>
      {text && (
        <>
          <pre className="max-h-56 overflow-auto rounded-md bg-[var(--color-surface)] p-3 text-xs">{text.trim() || "# No exportable settings"}</pre>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={button} disabled={disabled} onClick={() => void copy()}>
              <Copy className="size-3.5" /> Copy
            </button>
            <button type="button" className={button} disabled={disabled} onClick={() => download(file, text)}>
              <Download className="size-3.5" /> Download
            </button>
          </div>
          {notice && <p role="status" className={muted}>{notice}</p>}
        </>
      )}
    </>
  );
}

/** Stacks and databases have no application build tab. Export only portable
 * fields from the redacted workspace, leaving engine and YAML settings alone. */
export function ServiceConfigExport({ service }: { service: Database | ComposeService }) {
  const [file, setFile] = useState<ConfigFileName>("switchyard.toml");
  const config = dashboardConfig(service.kind === "database"
    ? { replicas: service.replicas }
    : { sourceType: service.sourceType, watchPaths: service.watchPaths });
  if (!config.deploy && !config.build) return null;
  return (
    <details className="rounded-lg border border-[var(--color-border)] p-3">
      <summary className="cursor-pointer text-sm font-semibold">Export configuration</summary>
      <div className="mt-3 space-y-3">
        <p className={muted}>{service.kind === "database"
          ? "Exports the replica count. Database credentials and engine settings stay private."
          : "Exports Git watch patterns. The Compose file defines individual services."}</p>
        <ConfigFileControls file={file} onFile={setFile} config={config} />
      </div>
    </details>
  );
}
