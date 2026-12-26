"use client";

import { useId, useState } from "react";
import { BrainCircuit, Cable, Check, KeyRound, RefreshCw, Trash2, X } from "lucide-react";
import { aiNodesUrl, aiProviderLabels, type AiNode, type AiProbe, type AiProviderType, type AiWirePreview } from "@/lib/ai-node";
import { DEFAULT_AI_PLAN, encodeAiPlan, findAiPreset, PRIVACY_TIERS, type AiPlan } from "@/lib/ai-nodes/catalog";
import { plannedConnection, type AiConnection } from "@/lib/ai-nodes/connection";
import { ApiError, apiFetch } from "@/lib/api-client";
import type { ProjectNode, Service } from "@/lib/dokploy";
import { hasDirtyFields } from "@/lib/dirty-guard";
import { useDialogFocus } from "./use-focus-trap";
import { AiPlanner } from "./AiPlanner";

const presets = [
  { label: "Mac mini / Local Ollama", name: "Local Ollama", providerType: "ollama",
    endpointUrl: "http://host.docker.internal:11434", defaultModel: "llama3.3:70b",
    hint: "Make sure Ollama listens on an address the dashboard and your services can reach." },
  { label: "Tailscale Peer", name: "Tailscale Ollama", providerType: "ollama",
    endpointUrl: "http://mac-mini.tailnet.ts.net:11434", defaultModel: "llama3.3:70b",
    hint: "Enter your peer’s MagicDNS name or 100.x.x.x address. Check tailnet access from both hosts." },
  { label: "Local Docker / vLLM", name: "Local vLLM", providerType: "vllm",
    endpointUrl: "http://host.docker.internal:8000/v1", defaultModel: "Qwen/Qwen2.5-Coder-32B-Instruct",
    hint: "Use the published port or a service name on a shared Docker network." },
  { label: "LM Studio", name: "LM Studio", providerType: "openai-compatible",
    endpointUrl: "http://host.docker.internal:1234/v1", defaultModel: "qwen2.5-coder-32b",
    hint: "Start the local server in LM Studio and enter a loaded model ID." },
  { label: "Cloud / OpenAI-Compatible", name: "Cloud model", providerType: "openai-compatible",
    endpointUrl: "https://api.openai.com/v1", defaultModel: "gpt-4o-mini",
    hint: "Set your provider’s HTTPS base URL and enter the API key separately." },
] as const;

function draftFor({ name, providerType, endpointUrl, defaultModel, fallbackModel }: AiConnection) {
  return { name, providerType, endpointUrl, defaultModel, fallbackModel: fallbackModel ?? "" };
}

interface Props {
  projects: ProjectNode[];
  services: Service[];
  node: AiNode | null;
  position?: AiNode["position"];
  initialEnvironmentId?: string;
  initialPlan?: AiPlan;
  canEdit: boolean;
  onChange: (node: AiNode | null) => void;
  onWired: () => void;
  onClose: () => void;
}

const field = "mt-1.5 block w-full rounded-lg border border-[var(--color-border-control)] bg-[var(--color-bg)] px-3 py-2 text-sm text-[var(--color-fg)] focus:border-[var(--color-info)]";
const secondary = "inline-flex items-center justify-center gap-2 rounded-lg border border-[var(--color-border-control)] px-3 py-2 font-medium enabled:hover:bg-[var(--color-surface-hover)] disabled:opacity-50";
const primary = "inline-flex items-center justify-center gap-2 rounded-lg bg-[var(--color-brand-strong)] px-3 py-2 font-semibold text-white enabled:hover:bg-[var(--color-brand-deep)] disabled:opacity-50";
const muted = "text-[var(--color-fg-muted)]";

async function mutate<T>(url: string, method = "POST", body?: unknown): Promise<T> {
  const response = await apiFetch(url, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return response.json();
}

export function AiNodeDialog({ projects, services, node, position, initialEnvironmentId, initialPlan, canEdit, onClose, onChange, onWired }: Props) {
  const title = useId();
  const list = useId();
  const destinations = projects.flatMap((p) => p.environments.map((e) => ({
    id: JSON.stringify([p.projectId, e.environmentId]), projectId: p.projectId, environmentId: e.environmentId,
    label: `${p.name} / ${e.name}`,
  })));
  const [target, setTarget] = useState(() => node ? JSON.stringify([node.projectId, node.environmentId])
    : initialEnvironmentId ? destinations.find((d) => d.environmentId === initialEnvironmentId)?.id : destinations[0]?.id);
  const scope = destinations.find((d) => d.id === target);
  const [preset, setPreset] = useState(0);
  const [plan, setPlan] = useState(() => node ? node.plan : plannedConnection(initialPlan) ? initialPlan : undefined);
  const [planning, setPlanning] = useState(false);
  const [proposal, setProposal] = useState(plan ?? DEFAULT_AI_PLAN);
  const planned = plannedConnection(plan);
  const [draft, setDraft] = useState(() => draftFor(node ?? planned ?? presets[0]));
  const tier = PRIVACY_TIERS.find(item => item.id === plan?.tier);
  const localModel = plan?.tier === "local" ? findAiPreset(plan.presetId) : undefined;
  const [key, setKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState<"delete" | "discard" | null>(null);
  const [serviceId, setServiceId] = useState("");
  const [includeKey, setIncludeKey] = useState(false);
  const [preview, setPreview] = useState<AiWirePreview>();
  const [wired, setWired] = useState(false);
  const changedPlan = node && (plan && encodeAiPlan(plan)) !== (node.plan && encodeAiPlan(node.plan));
  const dirty = !!key || clearKey || !!changedPlan || hasDirtyFields(draft, draftFor(node ?? planned ?? presets[preset]));
  const connectionChanged = !!node && (node.endpointUrl !== draft.endpointUrl.trim() || node.providerType !== draft.providerType);
  const needsKeyChoice = connectionChanged && node.hasApiKey && !key && !clearKey;
  const probe = connectionChanged ? undefined : node?.lastProbe;
  const targets = services.filter((s) => s.kind !== "database" && s.projectId === node?.projectId && s.environmentId === node?.environmentId);
  const selected = targets.find((s) => s.id === serviceId);
  function close() {
    if (busy) return;
    if (confirm) setConfirm(null);
    else if (dirty) setConfirm("discard");
    else onClose();
  }
  const dialog = useDialogFocus<HTMLDivElement>(close);

  function resetReview() {
    setPreview(undefined);
    setWired(false);
    setError("");
  }

  function edit(next: Partial<typeof draft>) {
    resetReview();
    // Never send an unsaved credential to a different server or provider.
    if (next.endpointUrl !== undefined || next.providerType !== undefined) setKey("");
    setDraft({ ...draft, ...next });
  }

  function applyProposal() {
    const connection = plannedConnection(proposal);
    if (!connection) return;
    resetReview();
    if (plan?.tier !== proposal.tier || plan.presetId !== proposal.presetId) {
      edit(draftFor(connection));
    }
    setPlan(proposal);
    setPlanning(false);
  }

  async function run(action: string, fn: () => Promise<void>) {
    if (!canEdit || busy) return;
    setBusy(action);
    setError("");
    try { await fn(); }
    catch (err) {
      setPreview(undefined);
      setError(err instanceof ApiError ? err.message : "Could not reach the dashboard. Refresh and try again.");
    } finally { setBusy(""); }
  }

  async function test(saved: AiNode) {
    setBusy("test");
    const lastProbe = await mutate<AiProbe>(aiNodesUrl(saved, saved.id, "probe"));
    onChange({ ...saved, lastProbe });
  }

  async function save() {
    if (!scope || needsKeyChoice || planning) return;
    const { node: saved } = await mutate<{ node: AiNode }>(aiNodesUrl(scope, node?.id), node ? "PATCH" : "POST", {
      ...draft, name: draft.name.trim(), endpointUrl: draft.endpointUrl.trim(),
      defaultModel: draft.defaultModel.trim(), fallbackModel: draft.fallbackModel.trim() || null,
      plan: plan ?? (node?.plan ? null : undefined),
      apiKey: clearKey ? null : key || undefined, position: node ? undefined : position,
    });
    setKey("");
    setClearKey(false);
    setIncludeKey(false);
    resetReview();
    setDraft(draftFor(saved));
    setPlan(saved.plan);
    onChange(saved);
    if (!saved.lastProbe) await test(saved);
  }

  async function wire() {
    if (!node || !selected || dirty) return;
    const result = await mutate<{ preview: AiWirePreview; node: AiNode }>(aiNodesUrl(node, node.id, "wire"), "POST", {
      serviceId: selected.id, includeApiKey: includeKey, revision: preview?.revision,
    });
    if (!preview) return setPreview(result.preview);
    setPreview(undefined);
    setWired(true);
    setIncludeKey(false);
    onChange(result.node);
    onWired();
  }

  return (
    <div className="sy-overlay fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-3 backdrop-blur-sm">
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={title}
        className="sy-enter flex max-h-[94dvh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] text-xs shadow-2xl">
        <header className="flex items-center gap-3 border-b border-[var(--color-border-strong)] p-4">
          <span className="rounded-xl bg-[var(--color-info-soft)] p-2 text-[var(--color-info)]"><BrainCircuit className="size-5" /></span>
          <div className="min-w-0 flex-1">
            <h2 id={title} className="truncate text-base font-semibold">{node?.name ?? "Add AI Node"}</h2>
            <p className={muted}>{node ? `AI model · ${scope?.label ?? "Environment unavailable"}` : "Connect a model server or hosted provider"}</p>
          </div>
          <button type="button" className="rounded-lg p-2 hover:bg-[var(--color-surface-hover)]" aria-label="Close AI node" onClick={close} disabled={!!busy}><X className="size-4" /></button>
        </header>
        {error && <p role="alert" className="bg-[var(--color-danger-soft)] px-5 py-3 text-[var(--color-danger)]">{error}</p>}
        {confirm ? (
          <div className="space-y-4 p-5" role="alert">
            <p className="text-sm font-semibold">{confirm === "delete" ? "Delete this AI node?" : "Discard unsaved changes?"}</p>
            {confirm === "delete" && <p className={muted}>The node and its saved key will be removed. Existing service variables and credentials will stay in place.</p>}
            <div className="flex justify-end gap-2">
              <button className={secondary} disabled={!!busy} onClick={() => setConfirm(null)}>Cancel</button>
              <button className={secondary + " text-[var(--color-danger)]"} disabled={!!busy} onClick={() => {
                if (confirm === "discard") return onClose();
                if (node) void run("delete", async () => {
                  await mutate(aiNodesUrl(node, node.id), "DELETE");
                  onChange(null);
                });
              }}>{confirm === "delete" ? "Confirm deletion" : "Discard"}</button>
            </div>
          </div>
        ) : (
          <div className="min-h-0 space-y-5 overflow-y-auto overscroll-contain p-5">
            <form onSubmit={(event) => { event.preventDefault(); if (!node || dirty) void run("save", save); }}>
              <fieldset className="space-y-4" disabled={!!busy || !canEdit}>
                {!node && <>
                  <label className="block">Project / environment
                    <select className={field} value={scope?.id ?? ""} onChange={(event) => {
                      resetReview();
                      setTarget(event.target.value);
                      setKey("");
                    }}>
                      {!scope && <option value="" disabled>Environment unavailable · choose another</option>}
                      {destinations.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
                    </select>
                  </label>
                  <div className="space-y-2 rounded-xl bg-[var(--color-info-soft)] p-3">
                    <label className="block font-semibold text-[var(--color-info)]">Quick connect
                      <select data-autofocus className={field + " font-normal"} value={plan ? -1 : preset} onChange={(event) => {
                        const index = Number(event.target.value);
                        if (!presets[index]) return;
                        setPlan(undefined);
                        setPlanning(false);
                        setPreset(index);
                        edit(draftFor(presets[index]));
                      }}>
                        {plan && <option value={-1} disabled>Using AI plan</option>}
                        {presets.map((p, index) => <option key={p.label} value={index}>{p.label}</option>)}
                      </select>
                    </label>
                    {!plan && <p className={muted}>{presets[preset].hint}</p>}
                  </div>
                </>}
                {(canEdit || plan) && (
                  <div className="space-y-3 rounded-xl border border-border-strong p-3">
                    {tier && (
                      <div className="space-y-1 leading-5">
                        <p className="font-semibold">{tier.label} · goal only</p>
                        {localModel && <>
                          <p>{localModel.name} · {localModel.hardware}</p>
                          <p>{localModel.requirements}</p>
                          <p className={muted}>Use your server’s actual address and loaded model ID. The suggested alias is editable.</p>
                        </>}
                        {plan?.turboQuant && <p>TurboQuant requested. Enable it separately on a supported model server.</p>}
                        <p className={muted}>{tier.note}</p>
                        <p className="text-warn">Check the address and fallbacks before testing. This goal does not control where data goes.</p>
                      </div>
                    )}
                    {canEdit && (
                      <div className="flex flex-wrap gap-2">
                        <button type="button" className={secondary} aria-expanded={planning} onClick={() => {
                          if (plan) setProposal(plan);
                          setPlanning(!planning);
                        }}>{planning ? "Close planner" : "Choose hardware & privacy"}</button>
                        {node && plan && <button type="button" className={secondary} onClick={() => {
                          resetReview();
                          setPlan(undefined);
                          setPlanning(false);
                        }}>Remove plan</button>}
                      </div>
                    )}
                    {planning && (
                      <div className="sy-enter space-y-3">
                        <AiPlanner value={proposal} onChange={setProposal} />
                        {plannedConnection(proposal) && (
                          <>
                            <p className={muted}>Changing the model or privacy goal replaces the connection fields and clears any typed key.</p>
                            <button type="button" className={secondary} onClick={applyProposal}>Use in connection</button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )}
                <div className="grid gap-3 sm:grid-cols-2">
                  <label>Name
                    <input required className={field} maxLength={100} value={draft.name} onChange={(event) => edit({ name: event.target.value })} />
                  </label>
                  <label>Provider
                    <select className={field} value={draft.providerType} onChange={(event) => edit({ providerType: event.target.value as AiProviderType })}>
                      {Object.entries(aiProviderLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                  </label>
                </div>
                <label className="block">Endpoint URL
                  <input type="url" required spellCheck={false} className={field + " font-mono"} maxLength={2048} value={draft.endpointUrl}
                    placeholder={plan && !localModel ? "Your provider’s HTTPS address" : undefined}
                    onChange={(event) => edit({ endpointUrl: event.target.value })} />
                </label>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label>Default model
                    <input required className={field} list={list} maxLength={256} value={draft.defaultModel}
                      onChange={(event) => edit({ defaultModel: event.target.value })} />
                  </label>
                  <label>Fallback model
                    <input className={field} list={list} placeholder="Optional" maxLength={256} value={draft.fallbackModel}
                      onChange={(event) => edit({ fallbackModel: event.target.value })} />
                  </label>
                  <datalist id={list}>{probe?.models.map((model) => <option key={model} value={model} />)}</datalist>
                </div>
                <div>
                  <label className="block">API key {node?.hasApiKey ? "· Saved" : "· Optional"}
                    <input type="password" autoComplete="new-password" className={field} maxLength={4096} value={key} disabled={clearKey}
                      placeholder={node?.hasApiKey ? "Leave blank to keep the stored key" : "Write only"}
                      onChange={(event) => { resetReview(); setKey(event.target.value); }} />
                  </label>
                  {node?.hasApiKey && canEdit && <label className="mt-2 flex items-center gap-2">
                    <input type="checkbox" checked={clearKey} onChange={(event) => {
                      resetReview();
                      setKey("");
                      setClearKey(event.target.checked);
                    }} /> Clear key
                  </label>}
                  {needsKeyChoice && (
                    <p role="status" className="mt-2 text-[var(--color-warn)]">Replace or clear the key when changing the endpoint or provider.</p>
                  )}
                  {(key || (node?.hasApiKey && !clearKey)) && /^http:\/\//i.test(draft.endpointUrl) &&
                    <p className="mt-2 text-[var(--color-warn)]">HTTP sends the key in plaintext. Use HTTPS or a trusted private network.</p>}
                </div>
                {canEdit && <div className="flex flex-wrap justify-end gap-2">
                  {node && <button type="button" className={secondary} disabled={dirty} onClick={() => void run("test", () => test(node))}>
                    <RefreshCw className={busy === "test" ? "size-3.5 animate-spin" : "size-3.5"} />
                    {busy === "test" ? "Testing…" : "Test Connection & Refresh Models"}
                  </button>}
                  {planning && <p className="mr-auto self-center text-fg-muted">Use the plan or close the planner first.</p>}
                  <button type="submit" className={primary} disabled={!scope || planning || needsKeyChoice || (!!node && !dirty)}>
                    {busy === "save" ? "Saving…" : node ? "Save changes" : "Add AI Node & Test"}
                  </button>
                </div>}
              </fieldset>
            </form>
            {probe && <section className="space-y-2 rounded-xl bg-[var(--color-surface)] p-3" aria-label="Last connection test">
              <div role="status" className="flex flex-wrap items-center gap-2">
                <strong className={probe.status === "online" ? "text-[var(--color-ok)]" : probe.status === "degraded" ? "text-[var(--color-warn)]" : "text-[var(--color-danger)]"}>
                  {{ online: "Online", degraded: "Degraded", offline: "Offline" }[probe.status]}
                </strong>
                <span>{probe.latencyMs}ms</span>
                <time className={muted} dateTime={probe.checkedAt}>{new Date(probe.checkedAt).toLocaleString()}</time>
              </div>
              {probe.error && <p>{probe.error} {probe.hint}</p>}
              {!!probe.models.length && <>
                <p className={muted}>{probe.models.length} discovered {probe.models.length === 1 ? "model" : "models"}{canEdit && " · Select to set the default"}</p>
                <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
                  {probe.models.map((model) => (
                    <button key={model} type="button" disabled={!canEdit || !!busy} aria-pressed={draft.defaultModel === model}
                      className="max-w-full rounded-lg bg-[var(--color-code-bg)] px-2 py-1.5 font-mono break-all aria-pressed:bg-[var(--color-info-soft)] aria-pressed:text-[var(--color-info)]"
                      onClick={() => edit({ defaultModel: model })}>{model}</button>
                  ))}
                </div>
              </>}
            </section>}
            {node && canEdit && <>
              <section className="space-y-3 border-t border-[var(--color-border-strong)] pt-4">
                <h3 className="flex items-center gap-2 text-sm font-semibold"><Cable className="size-4 text-[var(--color-info)]" />Wire to Service</h3>
                {!targets.length ? <p className={muted}>Add an application or Compose service in this environment to connect it.</p> :
                  <fieldset disabled={!!busy || dirty} className="space-y-3">
                    <label className="block">Target service
                      <select className={field} value={selected?.id ?? ""} onChange={(event) => {
                        resetReview();
                        setIncludeKey(false);
                        setServiceId(event.target.value);
                      }}>
                        <option value="">Choose a service</option>
                        {targets.map((s) => <option key={s.id} value={s.id}>{s.name} · {s.kind}{node.connectedServiceIds.includes(s.id) && " · Connected"}</option>)}
                      </select>
                    </label>
                    {node.hasApiKey && <label className="flex items-center gap-2">
                      <input type="checkbox" checked={includeKey} onChange={(event) => {
                        resetReview();
                        setIncludeKey(event.target.checked);
                      }} />
                      <KeyRound className="size-3.5" /> Include the saved API key in this service’s environment
                    </label>}
                    {selected && preview && (
                      <ul aria-label="Variable preview" className="divide-y divide-[var(--color-border-strong)] rounded-lg bg-[var(--color-code-bg)] px-3">
                        {preview.variables.map((v) => <li key={v.key} className="py-2">
                          <div className="flex flex-wrap justify-between gap-1">
                            <code className="break-all">{v.key}</code>
                            <span className={v.action === "update" ? "text-[var(--color-warn)]" : muted}>{v.action}</span>
                          </div>
                          <code className="break-all text-[var(--color-info)]">{v.secret ? "••••••••" : v.value}</code>
                        </li>)}
                      </ul>
                    )}
                    <p className={muted}>{dirty ? "Save node changes before wiring." :
                      "Only the listed variables change. Rewire to copy later edits, including key rotations. Remove old credentials in Variables."}</p>
                    {selected?.kind === "compose" && <p className={muted}>Make sure your Compose file passes the variables to the containers that use them.</p>}
                    {wired && selected && <p role="status" className="flex items-center gap-2 text-[var(--color-ok)]">
                      <Check className="size-4" />Variables saved. Deploy {selected.name} to use the changes.
                    </p>}
                    <button type="button" disabled={!selected} className={preview ? primary : secondary} onClick={() => void run("wire", wire)}>
                      {busy === "wire" ? "Working…" : preview ? "Apply variables" : "Preview variables"}
                    </button>
                  </fieldset>}
              </section>
              <button type="button" disabled={!!busy} className="inline-flex items-center gap-2 py-2 text-[var(--color-danger)]" onClick={() => {
                setError("");
                setConfirm("delete");
              }}><Trash2 className="size-3.5" />Delete AI Node</button>
            </>}
          </div>
        )}
      </div>
    </div>
  );
}
