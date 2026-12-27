"use client";

import { useEffect, useRef, useState } from "react";
import {
  Activity, ArrowUpRight, Bot, Check, CheckCircle2, ChevronDown, CircleAlert, Cpu,
  FileBox, KeyRound, Loader2, Monitor, Network, Plus, RefreshCw, Server, Terminal, Trash2,
} from "lucide-react";
import { CopyValue } from "@/components/devices/shared";
import { ApiError, apiFetch } from "@/lib/api-client";
import { containsSwitchyardCredential } from "@/lib/credential-pattern";
import { secureDashboardOrigin } from "@/lib/device-transport";
import type { ConnectionsView, Discovery, Endpoint, Protocol, SavedModel } from "@/lib/ai-connections/types";

async function request<T>(signal: AbortSignal, input?: object): Promise<T> {
  if (!secureDashboardOrigin(window.location.origin)) {
    throw new ApiError("Use HTTPS or a loopback dashboard to manage AI.", 403, "insecure_origin");
  }
  const body = input && JSON.stringify(input);
  if (body && containsSwitchyardCredential(body)) {
    throw new ApiError("Keep Switchyard credentials out of AI settings.", 400);
  }
  const response = await apiFetch("/api/ai/connections", {
    signal, redirect: "error", mode: "same-origin", cache: "no-store",
    ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body }),
  });
  const result = await response.json();
  signal.throwIfAborted();
  return result;
}

function message(cause: unknown) {
  if (cause instanceof ApiError) {
    if (cause.code === "insecure_origin") return "Open Switchyard over HTTPS or a loopback tunnel to manage AI.";
    if (cause.status === 403) return "You need owner or admin access to manage AI. Refresh to check your permissions.";
    if (cause.status === 502) return "No valid text reply. Check the loaded model, credentials and network access, then retry.";
    if ([400, 401, 409].includes(cause.status)) return cause.message;
  }
  return "Could not confirm the connection. Refresh to check before trying again.";
}

const starter: Endpoint = { kind: "compatible", name: "", model: "", url: "" };

function EndpointForm({ initial, busy, close, save }: {
  initial: Endpoint; busy: boolean; close: () => void;
  save: (input: Endpoint, key?: string) => void;
}) {
  const [fields, setFields] = useState(initial);
  const key = useRef<HTMLInputElement>(null);
  const ollama = fields.kind === "ollama";
  function update(changes: Partial<Endpoint>) {
    if (key.current && (changes.url !== undefined || changes.kind)) key.current.value = "";
    setFields(current => ({ ...current, ...changes }));
  }
  return (
    <form className="sy-enter space-y-3 border-t border-border pt-4" method="post" autoComplete="off"
      onSubmit={event => {
        event.preventDefault();
        const secret = key.current?.value;
        if (key.current) key.current.value = "";
        save({ ...fields, url: fields.url.trim(), name: fields.name.trim(), model: fields.model.trim() }, secret || undefined);
      }}>
      <fieldset className="space-y-3" disabled={busy}>
        <legend className="font-medium">Connect an endpoint</legend>
        <label className="sy-label">Protocol
          <select className="sy-field mt-1.5" value={fields.kind}
            onChange={event => update({ kind: event.target.value as Protocol })}>
            <option value="compatible">OpenAI-compatible</option>
            <option value="ollama">Ollama</option>
            <option value="messages">Anthropic-compatible</option>
          </select>
        </label>
        <label className="sy-label">Server address
          <input className="sy-field mt-1.5" value={fields.url} type="url" maxLength={2048} required
            placeholder={ollama ? "http://127.0.0.1:11434" : "https://models.example.com/v1"}
            onChange={event => update({ url: event.target.value })} />
        </label>
        <p className="sy-muted text-xs">Use a trusted base URL reachable from the dashboard. In Docker, 127.0.0.1 is inside the container.</p>
        <label className="sy-label">Model ID
          <input className="sy-field mt-1.5" value={fields.model} required maxLength={256} spellCheck={false}
            placeholder={ollama ? "llama3.2:latest" : "local-model"} onChange={event => update({ model: event.target.value })} />
        </label>
        <label className="sy-label">Display name
          <input className="sy-field mt-1.5" value={fields.name} required maxLength={80}
            placeholder="Office workstation" onChange={event => update({ name: event.target.value })} />
        </label>
        <label className="sy-label">API key <span className="text-fg-muted">(optional)</span>
          <input className="sy-field mt-1.5" type="password" ref={key} autoComplete="new-password" maxLength={4096} />
        </label>
        <p className="sy-muted text-xs">Keys are encrypted at rest. Use HTTPS or loopback. Changing the address clears the key.</p>
        <div className="flex flex-wrap gap-2">
          <button type="submit" className="sy-primary">Save connection</button>
          <button className="sy-button" type="button" onClick={close}>Cancel</button>
        </div>
      </fieldset>
    </form>
  );
}

const summary = "flex cursor-pointer list-none items-center gap-2 py-3 font-medium [&::-webkit-details-marker]:hidden";
const icon = "size-4 shrink-0 text-brand";
const chevron = "ml-auto size-4 text-fg-muted transition-transform group-open:rotate-180";

function Guides() {
  return (
    <div className="divide-y divide-border text-sm">
      <details className="group">
        <summary className={summary}><FileBox aria-hidden className={icon} />Load a GGUF file<ChevronDown aria-hidden className={chevron} /></summary>
        <div className="space-y-2 pb-3 text-fg-muted">
          <p>Install llama.cpp on the computer with your model. Open a terminal there and run this with a trusted file.</p>
          <CopyValue label="GGUF command" value={'switchyard ai load "my-model.gguf"'} />
          <p>Leave the terminal open, then refresh here. The model listens on loopback at port 8080. For a remote or containerized dashboard, share it through a paired device.</p>
        </div>
      </details>
      <details className="group">
        <summary className={summary}><Terminal aria-hidden className={icon} />Use a subscription<ChevronDown aria-hidden className={chevron} /></summary>
        <ol className="list-decimal space-y-2 pb-3 pl-5 text-fg-muted">
          <li>Sign in to Codex CLI, Claude Code or Gemini CLI in an isolated account with tools disabled. Keep this account separate from your apps and dashboard secrets.</li>
          <li>On the dashboard server, put the trusted launcher named <code>codex</code>, <code>claude</code> or <code>gemini</code> in a protected folder. Follow the isolation guide in <code>dashboard/AGENT_RUNTIME.md</code>.</li>
          <li>Set <code>SWITCHYARD_AGENT_CLI_DIR</code> to that absolute folder and <code>SWITCHYARD_AGENT_CLI_USER_ID</code> to the owner’s Dokploy user ID. Only this user can invoke the CLI.</li>
          <li>Restart the dashboard and refresh here to test your login.</li>
        </ol>
      </details>
      <details className="group">
        <summary className={summary}><Network aria-hidden className={icon} />Use another computer<ChevronDown aria-hidden className={chevron} /></summary>
        <p className="pb-3 text-fg-muted"><a href="#machines" className="underline underline-offset-2">Pair a computer</a> with local AI enabled. Choose Share capacity for a project, then choose that project above to see its models.</p>
      </details>
    </div>
  );
}

interface Row {
  id: string;
  title: string;
  detail: string;
  icon: typeof Bot;
  saved?: SavedModel;
  unavailable?: boolean;
}

function choices(data: Discovery, current: string, poolModel?: string): Row[] {
  const rows: Row[] = [
    ...data.models.map(saved => ({
      id: saved.id, title: saved.name, detail: saved.model + " · " + saved.url, icon: Server, saved,
    })),
    ...data.pool.map(({ id, model }) => ({
      id, title: model, detail: "Approved devices · Shared compute", icon: Network,
    })),
    ...data.drivers.filter(d => d.available || d.id === current).map(driver => ({
      id: driver.id, title: driver.name, icon: driver.subscription ? Terminal : Monitor,
      detail: !driver.available ? "Unavailable for this account" : driver.subscription
        ? "Subscription · Test to verify login" : "Configured on the dashboard server",
      unavailable: !driver.available,
    })),
  ];
  if (poolModel && !rows.some(row => row.id === current)) {
    rows.push({ id: current, title: poolModel, detail: "Device pool offline", icon: Network, unavailable: true });
  }
  rows.push({ id: "builtin", title: "Built-in analyzer", detail: "Checks your apps without sending data to a model", icon: Cpu });
  return rows;
}

export function Connections() {
  const [data, setData] = useState<Discovery>();
  const [project, setProject] = useState("");
  const [draft, setDraft] = useState<Endpoint>();
  const [removing, setRemoving] = useState("");
  const [pending, setPending] = useState("Checking this server…");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [generation, setGeneration] = useState(0);
  const active = useRef<AbortController | null>(null);
  const selection = data?.projects.find(item => item.projectId === project);
  const projectId = project || undefined;
  const current = selection?.id ?? data?.defaultId ?? "builtin";
  const rows = data ? choices(data, current, selection?.poolModel) : [];
  const found = data?.found.filter(item => !data.models.some(saved => saved.url === item.url &&
    saved.kind === item.kind && saved.model === item.model)) ?? [];
  const busy = !!pending;

  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    request<Discovery>(signal, { action: "discover", projectId }).then(setData).catch(cause => {
      if (signal.aborted) return;
      setData(undefined);
      setError(message(cause));
    }).finally(() => {
      if (signal.aborted) return;
      active.current = null;
      setPending("");
    });
    return () => { active.current?.abort(); active.current = null; };
  }, [generation, projectId]);

  function refresh(scope: string) {
    setPending("Checking this server…");
    setError("");
    setSuccess("");
    setRemoving("");
    setDraft(undefined);
    setProject(scope);
    setGeneration(value => value + 1);
  }

  async function perform(label: string, input: { action: string; [key: string]: unknown }) {
    if (active.current || !data) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setPending(label);
    setError("");
    setSuccess("");
    try {
      const result = await request<{ latencyMs?: number }>(signal, input);
      if (input.action === "test") {
        setSuccess(`Model replied in ${result.latencyMs} ms. No project data was sent.`);
        return;
      }
      setDraft(undefined);
      setRemoving("");
      const view = await request<ConnectionsView>(signal);
      setData({ ...data, ...view, defaultId: view.defaultId });
      setSuccess(input.action === "connect" ? "Connection saved. Test it or choose it below."
        : input.action === "remove" ? "Connection removed." : "Default saved for new sessions.");
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && [401, 403].includes(cause.status)) {
        setData(undefined);
        setDraft(undefined);
      }
      setError(message(cause));
    } finally {
      if (!signal.aborted) {
        active.current = null;
        setPending("");
      }
    }
  }

  function choose(id: string | null) {
    void perform("Saving default…", { action: "select", id, projectId });
  }

  return (
    <div className="sy-stagger grid min-w-0 items-start gap-4 [overflow-wrap:anywhere] lg:grid-cols-[minmax(0,1.55fr)_minmax(18rem,1fr)]">
      <section className="sy-card space-y-4" aria-labelledby="ai-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 font-semibold" id="ai-heading"><Bot aria-hidden className="size-5 text-brand" />Choose your AI</h2>
          <button className="sy-button" disabled={busy} onClick={() => refresh(data ? project : "")}>
            <RefreshCw aria-hidden className={busy ? "size-4 animate-spin" : "size-4"} />Refresh
          </button>
        </div>
        <label className="sy-label">Use for
          <select className="sy-field mt-1.5" disabled={busy || !data} value={project} onChange={event => refresh(event.target.value)}>
            <option value="">Switchyard default</option>
            {data?.projects.map(item => <option key={item.projectId} value={item.projectId}>{item.name}</option>)}
          </select>
        </label>
        <p className="sy-muted">{project ? "Overrides the default for new Agent Workbench sessions in this project."
          : "Used for new Agent Workbench sessions. Connected models can also draft workflows. Each project can choose its own model."}</p>
        {project && data && (selection?.id
          ? <button className="sy-button" disabled={busy} onClick={() => choose(null)}>Use Switchyard default</button>
          : <p className="text-sm text-brand">Following the Switchyard default</p>)}
        <div role="status" aria-live="polite">
          {pending && <p className="sy-status flex items-center gap-2 text-sm text-fg-muted"><Loader2 className="size-4 animate-spin" aria-hidden />{pending}</p>}
          {success && <p className="sy-status flex items-center gap-2 text-sm text-ok"><CheckCircle2 className="size-4 shrink-0" aria-hidden />{success}</p>}
        </div>
        {error && <p role="alert" className="sy-status flex items-start gap-2 text-sm text-danger"><CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />{error}</p>}
        {data && <>
          <div className="space-y-2">
            {rows.map(({ id, title, detail, icon: Icon, saved, unavailable }) => (
              <div key={id} aria-current={id === current || undefined}
                className={`rounded-xl border px-3 py-3 transition-colors ${id === current ? "border-brand bg-brand-soft" : "border-border-strong"}`}>
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex min-w-0 flex-[1_1_12rem] items-center gap-3">
                    <Icon aria-hidden className="size-5 shrink-0 text-fg-muted" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium">{title} {saved?.hasKey && <KeyRound className="inline size-3.5 text-fg-muted" aria-label="Key saved" />}</p>
                      <p className="mt-0.5 text-xs text-fg-muted">{detail}</p>
                    </div>
                  </div>
                  <div className="ml-auto flex items-center gap-2">
                    {id !== "builtin" && !unavailable &&
                      <button className="sy-button" disabled={busy} aria-label={`Test ${title}`}
                        onClick={() => perform("Waiting for a short reply…", { action: "test", id, projectId })}>
                        <Activity aria-hidden className="size-4" />Test
                      </button>}
                    {id === current && selection && !selection.id && !unavailable
                      ? <button className="sy-button" disabled={busy} aria-label={`Pin ${title} for this project`} onClick={() => choose(id)}>Pin here</button>
                      : id === current ? <span className="flex items-center gap-1 text-sm font-medium text-brand"><Check aria-hidden className="size-4" />Selected</span>
                      : <button className="sy-primary" disabled={busy} aria-label={`Use ${title}`} onClick={() => choose(id)}>Use</button>}
                    {saved && <button className="grid size-10 place-items-center rounded-lg text-fg-muted hover:bg-danger-soft hover:text-danger"
                      disabled={busy} aria-label={`Remove ${title}`} onClick={() => setRemoving(id)}><Trash2 aria-hidden className="size-4" /></button>}
                  </div>
                </div>
                {removing === id && <div className="sy-enter mt-2 space-y-2">
                  <p className="sy-muted">Remove this connection and its key? Any default using it will switch to the built-in analyzer.</p>
                  <div className="flex gap-2">
                    <button className="sy-button text-danger" disabled={busy} onClick={() => perform("Removing…", { action: "remove", id })}>Remove connection</button>
                    <button className="sy-button" disabled={busy} onClick={() => setRemoving("")}>Cancel</button>
                  </div>
                </div>}
              </div>
            ))}
          </div>
          <p className="sy-muted text-xs">Tests ask for a short reply and may use credits. Selected models can receive redacted questions and project details from editors and admins. Failed turns use the built-in analyzer.</p>
        </>}
      </section>
      <section className="sy-card space-y-4" aria-labelledby="ai-add">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="ai-add" className="font-semibold">Connect a model</h2>
          {!draft && <button className="sy-button" disabled={busy || !data} onClick={() => setDraft(starter)}>
            <Plus aria-hidden className="size-4" />Add endpoint
          </button>}
        </div>
        {draft ? <EndpointForm initial={draft} busy={busy} close={() => setDraft(undefined)}
          save={(fields, key) => perform("Saving connection…", { action: "connect", ...fields, key })} />
          : found.length ? <div className="space-y-2">
            <h3 className="text-xs font-medium text-fg-muted">Found nearby</h3>
            <div className="max-h-72 space-y-2 overflow-y-auto">
              {found.map(item => <button key={item.url + "#" + item.model} disabled={busy}
                className="flex w-full items-center gap-3 rounded-lg border border-border-strong p-3 text-left text-sm hover:bg-surface-hover"
                onClick={() => setDraft(item)}>
                <Monitor aria-hidden className={icon} />
                <span className="min-w-0 flex-1">{item.model}<span className="block text-xs text-fg-muted">{item.name} · {item.url}</span></span>
                <ArrowUpRight aria-hidden className="size-4 text-fg-muted" />
              </button>)}
            </div>
          </div> : <p className="sy-muted">Start Ollama, LM Studio, llama.cpp or vLLM on the dashboard host, then refresh to find models. You can also add a compatible server by address.</p>}
        <Guides />
      </section>
    </div>
  );
}
