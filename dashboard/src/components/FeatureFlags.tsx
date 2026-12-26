"use client";

import { useState } from "react";
import { Copy, Pencil, Plus } from "lucide-react";
import { ApiError, apiFetch } from "@/lib/api-client";
import { evaluateFeatureFlags, validFlagKey, type FeatureFlag } from "@/lib/feature-flags";
import type { SettingsEnvironment } from "@/lib/project-settings";
import { inputCls } from "./service/primitives";

interface Scope {
  projectId: string;
  environments: Pick<SettingsEnvironment, "environmentId" | "name">[];
}

const button = "inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-border-strong)] px-2.5 py-1.5 font-medium hover:bg-[var(--color-surface-hover)] disabled:opacity-50";
const muted = "leading-relaxed text-[var(--color-fg-muted)]";

export function FeatureFlags({ projectId, environments }: Scope) {
  const [snapshot, setSnapshot] = useState<{ flags: FeatureFlag[]; canEdit: boolean }>();
  const [editing, setEditing] = useState<FeatureFlag | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function request(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", flag?: FeatureFlag) {
    setBusy(true);
    setError("");
    try {
      const query = (method === "DELETE" || method === "PATCH") && flag ? "?key=" + encodeURIComponent(flag.key) : "";
      const payload = method === "PATCH" ? { enabled: flag?.enabled } : flag;
      const response = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/feature-flags${query}`, {
        method,
        cache: "no-store",
        ...(payload && method !== "DELETE"
          ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) } : {}),
      });
      setSnapshot(await response.json());
      setEditing(null);
    } catch (failure) {
      if (method === "GET") setSnapshot(undefined);
      setError(failure instanceof ApiError ? failure.message : "Could not reach the dashboard. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <details onToggle={event => {
      if (event.currentTarget === event.target && event.currentTarget.open && !editing && !busy) void request("GET");
    }}>
      <summary className="cursor-pointer text-sm font-medium">Feature flags</summary>
      <fieldset disabled={busy} aria-busy={busy} className="mt-3 min-w-0 space-y-3 text-xs disabled:opacity-60">
        {busy && <p role="status" className={muted}>{snapshot ? "Updating flags…" : "Loading flags…"}</p>}
        {editing ? (
          <FlagEditor flag={editing} environments={environments}
            onCancel={() => { setEditing(null); setError(""); }}
            onSave={flag => void request(editing.key ? "PUT" : "POST", flag)}
            onDelete={() => void request("DELETE", editing)} />
        ) : snapshot && (
          <>
            {!snapshot.flags.length && <p className={muted}>No feature flags yet.</p>}
            {snapshot.flags.map(flag => (
              <div key={flag.key} className="flex items-center gap-2">
                <code className="min-w-0 flex-1 break-all">{flag.key}</code>
                <span className={muted}>{flag.enabled ? flag.percentage + "%" : "Off"}</span>
                {snapshot.canEdit && (
                  <>
                    <input type="checkbox" role="switch" aria-label={`Enable ${flag.key}`}
                      checked={flag.enabled} className="accent-[var(--color-brand)]"
                      onChange={() => void request("PATCH", { ...flag, enabled: !flag.enabled })} />
                    <button type="button" className={button} aria-label={`Edit ${flag.key}`} onClick={() => setEditing(flag)}>
                      <Pencil className="size-3.5" />
                    </button>
                  </>
                )}
              </div>
            ))}
            {snapshot.canEdit && (
              <button type="button" className={button} onClick={() => setEditing({ key: "", enabled: false, percentage: 100, overrides: {} })}>
                <Plus className="size-3.5" /> Add flag
              </button>
            )}
            {!!snapshot.flags.length && <FlagExport projectId={projectId} environments={environments} flags={snapshot.flags} />}
          </>
        )}
        {error && <p role="alert" className="text-[var(--color-danger)]">{error}</p>}
        {!snapshot && error && <button type="button" className={button} onClick={() => void request("GET")}>Retry</button>}
      </fieldset>
    </details>
  );
}

function FlagEditor({ flag, environments, onCancel, onSave, onDelete }: {
  flag: FeatureFlag;
  environments: Scope["environments"];
  onCancel: () => void;
  onSave: (flag: FeatureFlag) => void;
  onDelete: () => void;
}) {
  const [deleting, setDeleting] = useState(false);
  const [key, setKey] = useState(flag.key);
  return (
    <form className="space-y-3 rounded-xl border border-[var(--color-border)] p-3" data-escape-handled
      onKeyDown={event => { if (event.key === "Escape") onCancel(); }}
      onSubmit={event => {
        event.preventDefault();
        if (!validFlagKey(key) || deleting) return;
        const form = new FormData(event.currentTarget);
        const overrides = { ...flag.overrides };
        for (const { environmentId } of environments) {
          const rule = form.get("rule-" + environmentId);
          if (rule === "on" || rule === "off") overrides[environmentId] = rule === "on";
          else if (rule === "") delete overrides[environmentId];
        }
        onSave({ key, enabled: form.has("enabled"), percentage: Number(form.get("percentage")), overrides });
      }}
    >
      <div className="flex gap-2">
        <label className="min-w-0 flex-1">Flag key
          <input required readOnly={!!flag.key} value={key} onChange={e => setKey(e.target.value)}
            placeholder="new-checkout" maxLength={64} className={inputCls + " mt-1 font-mono"} />
        </label>
        <label className="w-24">Rollout %
          <input required type="number" min={0} max={100} name="percentage" defaultValue={flag.percentage} className={inputCls + " mt-1"} />
        </label>
      </div>
      {key && !validFlagKey(key) && <p role="alert">Start with a letter and use letters, numbers, dots, dashes or underscores. Avoid reserved names.</p>}
      <label className="flex items-center gap-2">
        <input type="checkbox" name="enabled" defaultChecked={flag.enabled} className="accent-[var(--color-brand)]" />
        Enabled
      </label>
      <p className={muted}>Turning a flag off disables it everywhere. While enabled, environment overrides take priority over the rollout.</p>
      {environments.map(({ environmentId, name }) => (
        <label key={environmentId} className="flex items-center gap-2">
          <span className="min-w-0 flex-1 break-words">{name}</span>
          <select name={"rule-" + environmentId} className={inputCls + " max-w-44"}
            defaultValue={Object.hasOwn(flag.overrides, environmentId) ? flag.overrides[environmentId] ? "on" : "off" : ""}>
            <option value="">Use rollout</option>
            <option value="on">On for everyone</option>
            <option value="off">Off for everyone</option>
          </select>
        </label>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        {deleting ? (
          <>
            <span className="break-all">Delete {flag.key}?</span>
            <button type="button" className={button + " text-[var(--color-danger)]"} onClick={onDelete}>Confirm delete</button>
            <button type="button" className={button} onClick={() => setDeleting(false)}>Cancel</button>
          </>
        ) : (
          <>
            <button type="submit" className={button} disabled={!validFlagKey(key)}>Save flag</button>
            <button type="button" className={button} onClick={onCancel}>Cancel</button>
            {flag.key && <button type="button" className="ml-auto text-[var(--color-danger)]" onClick={() => setDeleting(true)}>Delete</button>}
          </>
        )}
      </div>
    </form>
  );
}

function FlagExport({ projectId, environments, flags }: Scope & { flags: FeatureFlag[] }) {
  const [environmentId, setEnvironmentId] = useState("");
  const [subject, setSubject] = useState("");
  const [status, setStatus] = useState("");
  const { SWITCHYARD_FLAGS } = evaluateFeatureFlags(flags, { projectId, environmentId, subject: subject || undefined });
  return (
    <details className="space-y-2" onChange={() => setStatus("")}>
      <summary className="cursor-pointer font-medium">Evaluate and export</summary>
      <label className="block">Environment
        <select className={inputCls + " mt-1"} value={environmentId} onChange={e => setEnvironmentId(e.target.value)}>
          <option value="">Project defaults</option>
          {environments.map(env => <option key={env.environmentId} value={env.environmentId}>{env.name}</option>)}
        </select>
      </label>
      <label className="block">Subject ID
        <input className={inputCls + " mt-1"} value={subject} onChange={e => setSubject(e.target.value)} placeholder="anonymous" maxLength={256} />
      </label>
      <p className={muted}>Each subject gets a stable rollout assignment. Copy this snapshot into the SWITCHYARD_FLAGS variable for that subject.</p>
      <textarea className={inputCls + " font-mono"} aria-label="SWITCHYARD_FLAGS JSON" readOnly value={SWITCHYARD_FLAGS} />
      <button type="button" className={button} onClick={async () => {
        try {
          await navigator.clipboard.writeText(SWITCHYARD_FLAGS);
          setStatus("Copied");
        } catch { setStatus("Select the JSON above to copy it manually."); }
      }}><Copy className="size-3.5" /> Copy JSON</button>
      {status && <p role="status" className={muted}>{status}</p>}
    </details>
  );
}
