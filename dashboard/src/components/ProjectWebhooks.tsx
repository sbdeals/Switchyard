"use client";

import { useRef, useState, useTransition, type FormEvent } from "react";
import { ApiError, apiFetch } from "@/lib/api-client";
import { projectWebhookEvents, type ProjectWebhookSummary } from "@/lib/project-webhooks-types";

const button = "rounded-lg border border-[var(--color-border-strong)] px-2.5 py-1.5 font-medium text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)] disabled:opacity-40";
const input = "min-w-0 w-full rounded-lg border border-[var(--color-border-control)] bg-[var(--color-surface)] px-2.5 py-2 focus-visible:outline-[var(--color-brand)]";
const muted = "leading-relaxed text-[var(--color-fg-muted)]";
const box = "space-y-3 rounded-xl border border-[var(--color-border)] p-3";

interface Settings {
  webhooks: ProjectWebhookSummary[];
  persistent: boolean;
  deployObserverAvailable: boolean;
}

export function ProjectWebhooks({ projectId }: { projectId: string }) {
  const [settings, setSettings] = useState<Settings>();
  const [editing, setEditing] = useState<ProjectWebhookSummary | "new">();
  const [deleting, setDeleting] = useState<string>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, start] = useTransition();
  const url = "/api/projects/" + encodeURIComponent(projectId) + "/webhooks";

  function run(task: () => Promise<void>) {
    setError("");
    setNotice("");
    start(async () => {
      try { await task(); }
      catch (e) { setError(e instanceof ApiError ? e.message : "Could not reach the dashboard. Try again."); }
    });
  }

  function load() {
    run(async () => setSettings(await (await apiFetch(url, { cache: "no-store" })).json()));
  }

  function change(action: "save" | "delete" | "test", id?: string, data?: unknown) {
    run(async () => {
      const response = await apiFetch(url + (id ? "?id=" + encodeURIComponent(id) : ""), {
        method: action === "delete" ? "DELETE" : action === "save" && id ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action === "test" ? { action } : data),
      });
      if (action === "test") {
        const result: { status: number; latencyMs: number; ok: boolean } = await response.json();
        const message = "HTTP " + result.status + " · " + result.latencyMs + " ms";
        if (result.ok) setNotice("Test delivered · " + message);
        else setError("Test rejected · " + message);
        return;
      }
      const { webhooks }: Pick<Settings, "webhooks"> = await response.json();
      setSettings(current => current && { ...current, webhooks });
      setEditing(undefined);
      setDeleting(undefined);
      setNotice(action === "delete" ? "Webhook removed." : "Webhook saved.");
    });
  }

  return (
    <details onToggle={e => { if (e.currentTarget.open && !pending && !editing) load(); }}>
      <summary className="cursor-pointer text-sm font-medium">Outbound webhooks</summary>
      <fieldset disabled={pending} className="mt-3 min-w-0 space-y-3 text-xs">
        {settings && <>
          <p className={muted}>Send signed events to a public HTTPS endpoint. Only the origin and header names are shown after saving.</p>
          {!settings.persistent && <p className={muted}>Set SWITCHYARD_STORE_URL to keep webhooks across dashboard restarts.</p>}
          {!editing && settings.webhooks.map(hook => (
            <div key={hook.id} className={box}>
              <div className="break-all font-medium">{hook.origin} {!hook.enabled && "· Paused"}</div>
              <p className={muted}>{hook.events.map(event => projectWebhookEvents[event]).join(" · ")}</p>
              {deleting === hook.id ? (
                <div className="flex flex-wrap items-center gap-2">
                  Remove this webhook?
                  <button type="button" className={button} onClick={() => change("delete", hook.id)}>Remove</button>
                  <button type="button" className={button} onClick={() => setDeleting(undefined)}>Cancel</button>
                </div>
              ) : (
                <div className="flex flex-wrap gap-2">
                  <button type="button" className={button} onClick={() => change("test", hook.id)}>Send test</button>
                  <button type="button" className={button} onClick={() => { setEditing(hook); setDeleting(undefined); setNotice(""); setError(""); }}>Edit</button>
                  <button type="button" className={button} onClick={() => setDeleting(hook.id)}>Remove…</button>
                </div>
              )}
            </div>
          ))}
          {editing ? (
            <WebhookForm hook={editing === "new" ? undefined : editing} deployObserver={settings.deployObserverAvailable}
              save={change} cancel={() => { setEditing(undefined); setError(""); }} />
          ) : (
            <button type="button" className={button} onClick={() => { setEditing("new"); setDeleting(undefined); setNotice(""); setError(""); }}>Add webhook</button>
          )}
        </>}
        {error && <p role="alert" className="text-[var(--color-danger)]">{error}</p>}
        {error && !settings && <button type="button" className={button} onClick={load}>Retry</button>}
        {(pending || notice) && <p role="status" className={muted}>{pending ? "Working…" : notice}</p>}
      </fieldset>
    </details>
  );
}

function WebhookForm({ hook, deployObserver, save, cancel }: {
  hook?: ProjectWebhookSummary;
  deployObserver: boolean;
  save: (action: "save", id: string | undefined, data: unknown) => void;
  cancel: () => void;
}) {
  const keyInput = useRef<HTMLInputElement>(null);
  const [reveal, setReveal] = useState(false);
  const [newUrl, setNewUrl] = useState(false);
  const [replaceHeaders, setReplaceHeaders] = useState(false);
  const [rows, setRows] = useState<number[]>([]);
  const [error, setError] = useState("");
  const editHeaders = !hook?.headerNames.length || newUrl || replaceHeaders;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    const data = new FormData(event.currentTarget);
    const entries = rows.map(row => [String(data.get("header" + row)).trim(), data.get("value" + row)]);
    const headers = Object.fromEntries(entries);
    if (editHeaders && Object.keys(headers).length !== entries.length) {
      setError("Use each header name only once.");
      return;
    }
    save("save", hook?.id, {
      url: data.get("url") || undefined, secret: data.get("secret") || undefined,
      events: data.getAll("event"), enabled: data.has("enabled"), headers: editHeaders ? headers : undefined,
    });
  }

  return (
    <form onSubmit={submit} className={box} autoComplete="off">
      <label className="block space-y-1">
        <span>{hook ? "Replace URL for " + hook.origin + " (optional)" : "Endpoint URL"}</span>
        <input name="url" type="url" required={!hook} maxLength={2048} className={input} spellCheck={false}
          placeholder="https://example.com/hooks" onChange={event => setNewUrl(Boolean(event.target.value))} />
      </label>
      <fieldset className="space-y-1.5">
        <legend className="mb-1 font-medium">Events</legend>
        {Object.entries(projectWebhookEvents).map(([event, label]) => (
          <label key={event} className="flex items-center gap-2">
            <input type="checkbox" name="event" value={event} className="accent-[var(--color-brand)]"
              defaultChecked={hook ? hook.events.some(key => key === event) : event.startsWith("deploy.")} />
            {label}
          </label>
        ))}
        {!deployObserver && <p className={muted}>Deployment events require the dashboard’s Dokploy collector credentials.</p>}
      </fieldset>
      <label className="block space-y-1">
        <span>Signing key{hook && !newUrl && " (leave blank to keep)"}</span>
        <input ref={keyInput} type={reveal ? "text" : "password"} name="secret" required={!hook || newUrl}
          autoComplete="new-password" spellCheck={false} className={input} placeholder="32–128 base64url characters" />
      </label>
      <div className="flex gap-2">
        <button type="button" className={button} onClick={() => {
          if (keyInput.current) keyInput.current.value = Array.from(crypto.getRandomValues(new Uint8Array(32)),
            byte => byte.toString(16).padStart(2, "0")).join("");
          setReveal(true);
        }}>Generate</button>
        <button type="button" className={button} onClick={() => setReveal(!reveal)}>{reveal ? "Hide" : "Show"}</button>
      </div>
      <p className={muted}>Copy the key before saving. Verify <code>x-switchyard-signature</code> as <code>sha256=</code> plus the hex HMAC-SHA256 of <code>x-switchyard-timestamp.rawBody</code>.</p>
      {!!hook?.headerNames.length && !newUrl && (
        <label className="flex items-center gap-2 break-all">
          <input type="checkbox" checked={replaceHeaders} onChange={event => setReplaceHeaders(event.target.checked)} />
          Replace or clear saved headers ({hook.headerNames.join(", ")})
        </label>
      )}
      {hook && newUrl && <p className={muted}>Replacing the URL clears the previous key and headers. Enter new credentials here.</p>}
      {editHeaders && <>
        {rows.map(row => (
          <div key={row} className="flex items-center gap-1.5">
            <input required name={"header" + row} aria-label="Header name" className={input} placeholder="Header" maxLength={64} />
            <input required name={"value" + row} type="password" aria-label="Header value" className={input} placeholder="Value" maxLength={4096} autoComplete="new-password" />
            <button type="button" aria-label="Remove header" className={button} onClick={() => setRows(rows.filter(n => n !== row))}>×</button>
          </div>
        ))}
        <button type="button" className={button} disabled={rows.length >= 16} onClick={() => setRows([...rows, (rows.at(-1) ?? 0) + 1])}>Add custom header</button>
      </>}
      <label className="flex items-center gap-2">
        <input type="checkbox" name="enabled" defaultChecked={hook?.enabled ?? true} /> Enable deliveries
      </label>
      {error && <p role="alert" className="text-[var(--color-danger)]">{error}</p>}
      <div className="flex gap-2">
        <button type="submit" className={button}>Save webhook</button>
        <button type="button" className={button} onClick={cancel}>Cancel</button>
      </div>
    </form>
  );
}
