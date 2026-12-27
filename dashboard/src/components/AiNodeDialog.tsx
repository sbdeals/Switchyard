"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { BrainCircuit, Cable, Check, ChevronDown, Cloud, Cpu, KeyRound, RefreshCw, Server, Trash2, X } from "lucide-react";
import { aiNodesUrl, aiProviderLabels, isAiModel, type AiNode, type AiProbe, type AiProviderType, type AiWirePreview } from "@/lib/ai-node";
import { DEFAULT_AI_PLAN, encodeAiPlan, findAiPreset, PRIVACY_TIERS, type AiPlan } from "@/lib/ai-nodes/catalog";
import { plannedConnection, type AiConnection } from "@/lib/ai-nodes/connection";
import { cloudProviders, connectionMode, localRuntimes, type ConnectionMode, type ConnectionPreset } from "@/lib/ai-nodes/connection-presets";
import { glide, reveal } from "@/lib/motion";
import { ApiError, apiFetch } from "@/lib/api-client";
import { containsSwitchyardCredential } from "@/lib/credential-pattern";
import { secureDashboardOrigin } from "@/lib/device-transport";
import type { ProjectNode, Service } from "@/lib/dokploy";
import { hasDirtyFields } from "@/lib/dirty-guard";
import { useDialogFocus } from "./use-focus-trap";
import { AiPlanner } from "./AiPlanner";

const modes = {
  cloud: {
    label: "Cloud / ChatGPT & Hosted", Icon: Cloud,
    description: "Connect OpenAI / ChatGPT, Anthropic, Gemini, or Verified TEE in seconds.",
  },
  local: {
    label: "Self-Hosted / Local AI", Icon: Server,
    description: "Run privately on your Mac mini, laptop, or GPU with Ollama, LM Studio, vLLM, or MLX.",
  },
};

const emptyConnection: AiConnection = { name: "", providerType: "openai-compatible", endpointUrl: "", defaultModel: "" };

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

const field = "mt-1.5 block min-h-10 w-full min-w-0 rounded-lg border border-border-control bg-bg px-3 py-2 text-sm font-normal text-fg focus:border-info";
const secondary = "inline-flex items-center justify-center gap-2 rounded-lg border border-[var(--color-border-control)] px-3 py-2 font-medium enabled:hover:bg-[var(--color-surface-hover)] disabled:opacity-50";
const primary = "inline-flex items-center justify-center gap-2 rounded-lg bg-[var(--color-brand-strong)] px-3 py-2 font-semibold text-white enabled:hover:bg-[var(--color-brand-deep)] disabled:opacity-50";
const muted = "text-[var(--color-fg-muted)]";

const step = "inline-grid size-5 shrink-0 place-items-center rounded-full bg-brand-soft text-xs font-semibold text-brand";
const closed = { height: 0, opacity: 0 };
const open = { height: "auto", opacity: 1 };

function Reveal({ children }: { children: ReactNode }) {
  const reduce = useReducedMotion();
  const panel = useRef<HTMLFieldSetElement>(null);
  // An outgoing disclosure must stop accepting focus and participating in
  // native form validation immediately, even while its height animates out.
  return (
    <fieldset ref={panel} disabled={!children} inert={!children} className="min-w-0">
      <AnimatePresence initial={false}>
        {children && (
          <motion.div initial={reduce ? false : closed} animate={open} exit={closed}
            transition={reduce ? { duration: 0 } : reveal} className="overflow-clip"
            onAnimationComplete={() => {
              // Focus can enter a newly opened panel while its height is still zero.
              const active = document.activeElement;
              if (active instanceof HTMLElement && panel.current?.contains(active)) active.scrollIntoView({ block: "nearest" });
            }}>
            {children}
          </motion.div>
        )}
      </AnimatePresence>
    </fieldset>
  );
}

function ModePicker({ mode, choose }: { mode?: ConnectionMode; choose: (mode: ConnectionMode) => void }) {
  const reduce = useReducedMotion();
  const descriptionId = useId();
  return (
    <fieldset className="min-w-0">
      <legend className="mb-3 flex items-center gap-2 text-sm font-semibold">
        <span className={step}>1</span>Choose how to connect
      </legend>
      <div className="grid gap-2.5 sm:grid-cols-2">
        {(["cloud", "local"] as const).map(id => {
          const { label, description, Icon } = modes[id];
          const selected = mode === id;
          return (
            <button key={id} type="button" aria-label={label} aria-pressed={selected}
              aria-describedby={mode ? undefined : descriptionId + id}
              data-autofocus={(!mode && id === "cloud") || undefined}
              className="flex min-w-0 flex-col rounded-xl border border-border-control bg-surface p-3 text-left transition-colors enabled:hover:border-brand enabled:hover:bg-surface-hover aria-pressed:border-brand aria-pressed:bg-brand-soft aria-pressed:ring-1 aria-pressed:ring-inset aria-pressed:ring-brand"
              onClick={() => choose(id)}>
              <span className="flex w-full items-center gap-2">
                <Icon aria-hidden="true" className={id === "cloud" ? "size-4 shrink-0 text-info" : "size-4 shrink-0 text-teal"} />
                <span className="flex-1 text-[13px] font-semibold text-fg">{label}</span>
                <motion.span aria-hidden="true" initial={false} animate={{ scale: selected ? 1 : 0.88 }}
                  transition={reduce ? { duration: 0 } : { ...glide, duration: reveal.duration }}
                  className={selected ? "rounded-full bg-brand-strong p-0.5 text-white" : "size-4 rounded-full border border-border-control"}>
                  {selected && <Check className="size-3" />}
                </motion.span>
              </span>
              <AnimatePresence initial={false}>
                {!mode && <motion.span className="block overflow-hidden" exit={closed} transition={reduce ? { duration: 0 } : reveal}>
                  <span id={descriptionId + id} className="block pt-2 leading-5 text-fg-muted">{description}</span>
                </motion.span>}
              </AnimatePresence>
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

async function mutate<T>(url: string, method = "POST", body?: unknown): Promise<T> {
  const response = await apiFetch(url, {
    method, mode: "same-origin", redirect: "error", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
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
  const [plan, setPlan] = useState(() => node ? node.plan : plannedConnection(initialPlan) ? initialPlan : undefined);
  const [selectedMode, setMode] = useState<ConnectionMode | undefined>(() =>
    plan ? plan.tier === "local" ? "local" : "cloud" : undefined);
  const mode = node ? connectionMode(node) : selectedMode;
  const [preset, setPreset] = useState<ConnectionPreset>();
  const [advanced, setAdvanced] = useState(() => !!plan && plan.tier !== "local");
  const [planning, setPlanning] = useState(false);
  const [proposal, setProposal] = useState(plan ?? DEFAULT_AI_PLAN);
  const baseline = node ?? preset ?? plannedConnection(plan) ?? emptyConnection;
  const [draft, setDraft] = useState(() => draftFor(baseline));
  const cloud = mode === "cloud";
  const choices = cloud ? cloudProviders : localRuntimes;
  const ready = !!(node || preset || plan);
  const planProvider = plan?.tier === "tee" ? "tee" : plan?.tier === "policy" ? "custom" : undefined;
  const choice = node ? undefined : preset ?? choices.find(item => item.id === planProvider);
  const customServer = choice && (draft.providerType !== choice.providerType ||
    (!!choice.endpointUrl && draft.endpointUrl.trim() !== choice.endpointUrl));
  const keyRequired = !customServer && (choice?.id === "openai" || choice?.id === "anthropic");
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
  const dirty = !!key || clearKey || !!changedPlan || hasDirtyFields(draft, draftFor(baseline));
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
  const endpointInput = useRef<HTMLInputElement>(null);
  const resultPanel = useRef<HTMLElement>(null);
  const nextFocus = useRef<"endpoint" | "result" | null>(null);
  useEffect(() => {
    if (busy) return;
    if (nextFocus.current === "endpoint") endpointInput.current?.focus();
    if (nextFocus.current === "result") resultPanel.current?.focus();
    nextFocus.current = null;
  }, [planning, advanced, busy, probe]);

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

  function chooseConnection(nextMode: ConnectionMode, nextPreset?: ConnectionPreset) {
    if (mode === nextMode && !nextPreset) return;
    const next = draftFor(nextPreset ?? emptyConnection);
    if (draft.name && draft.name !== baseline.name) next.name = draft.name;
    edit(next);
    setMode(nextMode);
    setPreset(nextPreset);
    // A cloud handoff describes a goal, not a particular provider. Keep its
    // warnings and HTTPS requirement when the user picks a hosted provider.
    if (nextMode !== mode || !cloud) setPlan(undefined);
    setPlanning(false);
    setAdvanced(false);
  }

  function applyProposal() {
    const connection = plannedConnection(proposal);
    if (!connection) return;
    resetReview();
    if (plan?.tier !== proposal.tier || plan.presetId !== proposal.presetId) {
      edit(draftFor(connection));
      setMode(proposal.tier === "local" ? "local" : "cloud");
      setPreset(undefined);
      setAdvanced(proposal.tier !== "local");
    }
    setPlan(proposal);
    nextFocus.current = "endpoint";
    setPlanning(false);
  }

  async function run(action: string, fn: () => Promise<void>) {
    if (!canEdit || busy) return;
    setBusy(action);
    setError("");
    try { await fn(); }
    catch (err) {
      setPreview(undefined);
      if (action === "save" && err instanceof ApiError && err.status === 400) setAdvanced(true);
      setError(err instanceof ApiError ? err.message : "Could not reach the dashboard. Refresh and try again.");
    } finally { setBusy(""); }
  }

  async function test(saved: AiNode) {
    setBusy("test");
    const lastProbe = await mutate<AiProbe>(aiNodesUrl(saved, saved.id, "probe"));
    nextFocus.current = "result";
    onChange({ ...saved, lastProbe });
  }

  async function save() {
    if (!ready || !scope || needsKeyChoice || planning) return;
    if (key && !secureDashboardOrigin(location.origin)) {
      return setError("Use HTTPS or a loopback dashboard to save a provider key.");
    }
    if (containsSwitchyardCredential(JSON.stringify([draft, key]))) {
      return setError("Keep Switchyard credentials out of AI settings.");
    }
    // Collapsed inputs aren't part of native form validation. Bring them
    // back into view before asking the user to fix a value.
    if (!draft.name.trim() || !/^https?:\/\//i.test(draft.endpointUrl.trim()) || !URL.canParse(draft.endpointUrl)) {
      setAdvanced(true);
      return setError(!draft.name.trim() ? "Enter a name for the AI node." : "Enter a valid HTTP or HTTPS server address.");
    }
    if ((planProvider || choice?.id === "tee") && !/^https:\/\//i.test(draft.endpointUrl.trim())) {
      setAdvanced(true);
      return setError("Use an HTTPS address for a cloud privacy goal.");
    }
    if (!isAiModel(draft.defaultModel.trim())) return setError("Enter a default model ID without spaces or environment expressions.");
    if (draft.fallbackModel.trim() && !isAiModel(draft.fallbackModel.trim())) {
      setAdvanced(true);
      return setError("Enter a fallback model ID without spaces or environment expressions.");
    }
    if (keyRequired && !key) return setError("Enter the API key for this provider.");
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
    if (saved.lastProbe) nextFocus.current = "result";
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

  const planner = canEdit && (node || mode === "local" || advanced) && (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" aria-expanded={planning} aria-label={planning ? "Close planner" : "Choose hardware & privacy"}
          className="inline-flex min-h-9 items-center gap-2 rounded-md font-medium text-brand hover:underline"
          onClick={() => {
            if (plan) setProposal(plan);
            setPlanning(!planning);
          }}>
          <Cpu aria-hidden="true" className="size-4" />
          {planning ? "Close planner" : "Choose hardware & privacy"}
          <ChevronDown aria-hidden="true" className={planning ? "size-3.5 rotate-180" : "size-3.5"} />
        </button>
        {(node || cloud) && plan && <button type="button" className={secondary} onClick={() => {
          resetReview();
          if (!node) setPreset(choice);
          setPlan(undefined);
          setPlanning(false);
        }}>Remove plan</button>}
      </div>
      <Reveal>
        {planning && (
          <div className="space-y-3 rounded-xl border border-border-strong p-3">
            <AiPlanner value={proposal} onChange={setProposal} />
            {plannedConnection(proposal) && <>
              <p className={muted}>Changing the model or privacy goal replaces the connection fields and clears any typed key.</p>
              <button type="button" className={secondary} onClick={applyProposal}>Use in connection</button>
            </>}
          </div>
        )}
      </Reveal>
    </div>
  );

  const endpoint = ready && (node || !cloud || advanced) && (
    <label className="block">Endpoint URL
      <input ref={endpointInput} type="url" required spellCheck={false} className={field + " scroll-my-6 font-mono"} maxLength={2048} value={draft.endpointUrl}
        data-autofocus={(!node && !!plan && canEdit) || undefined}
        placeholder={cloud ? "Your provider’s HTTPS address" : undefined}
        onChange={(event) => edit({ endpointUrl: event.target.value })} />
    </label>
  );
  const apiKey = ready && (node || cloud || advanced) && (
    <div>
      <label className="block">API key{node?.hasApiKey ? " · Saved" : keyRequired ? "" : " · Optional"}
        <input type="password" autoComplete="new-password" className={field} maxLength={4096} value={key}
          required={keyRequired} disabled={clearKey || (!node && cloud && !draft.endpointUrl.trim())}
          placeholder={node?.hasApiKey ? "Leave blank to keep the stored key" :
            cloud && !draft.endpointUrl.trim() ? "Set the address in Advanced options first" : "Paste your API key"}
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
        <p role="status" className="mt-2 text-warn">Replace or clear the key when changing the endpoint or provider.</p>
      )}
    </div>
  );
  const extraFields = (node || advanced) && <>
    <div className="grid gap-3 sm:grid-cols-2">
      <label>Name
        <input required className={field} maxLength={100} value={draft.name} onChange={(event) => edit({ name: event.target.value })} />
      </label>
      <label>{node ? "Provider" : "API protocol"}
        <select className={field} value={draft.providerType} onChange={(event) => edit({ providerType: event.target.value as AiProviderType })}>
          {Object.entries(aiProviderLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
    </div>
    {(node || cloud) && endpoint}
  </>;
  const fallback = (node || advanced) && (
    <label className="block">Fallback model
      <input className={field} list={list} placeholder="Optional" maxLength={256} value={draft.fallbackModel}
        onChange={(event) => edit({ fallbackModel: event.target.value })} />
    </label>
  );
  const models = node ? probe?.models : choice && !customServer ? [choice.defaultModel, ...(choice.models ?? [])].filter(Boolean) : [];
  const guidance = customServer ? "You changed the server or protocol. Check the address and use a key issued for that server." :
    choice?.hint ?? "Start your model server, then check the suggested address and enter the loaded model ID.";

  return (
    <div className="sy-overlay fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-3 backdrop-blur-sm">
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={title}
        className="sy-enter flex max-h-[94dvh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] text-xs shadow-2xl">
        <header className="flex items-center gap-3 border-b border-[var(--color-border-strong)] p-4">
          <span className="rounded-xl bg-[var(--color-info-soft)] p-2 text-[var(--color-info)]"><BrainCircuit className="size-5" /></span>
          <div className="min-w-0 flex-1">
            <h2 id={title} className="truncate text-base font-semibold">{node?.name ?? "Add AI Node"}</h2>
            <p className={muted}>{node && mode ? `${modes[mode].label} · ${scope?.label ?? "Environment unavailable"}`
              : destinations.length === 1 && scope ? scope.label : "Connect a local or hosted model"}</p>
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
          <div className="min-h-0 space-y-5 overflow-y-auto overscroll-contain p-4 sm:p-5">
            <form onSubmit={(event) => { event.preventDefault(); if (!node || dirty) void run("save", save); }}>
              <fieldset className="min-w-0" disabled={!!busy || !canEdit}>
                {!node && <>
                  {(destinations.length !== 1 || !scope) && (
                    <label className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-fg-muted">Project / environment
                      <select className="min-h-9 min-w-0 flex-1 basis-48 truncate rounded-lg border border-border-control bg-bg px-2 text-fg"
                        value={scope?.id ?? ""} onChange={(event) => {
                          resetReview();
                          setTarget(event.target.value);
                          setKey("");
                        }}>
                        {!scope && <option value="" disabled>Environment unavailable · choose another</option>}
                        {destinations.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
                      </select>
                    </label>
                  )}
                  <ModePicker mode={mode} choose={chooseConnection} />
                  <Reveal>
                    {mode && <div className="px-1 pt-4 pb-1">
                      <label className="block">
                        <span className="flex items-center gap-2 text-sm font-semibold">
                          <span className={step}>2</span>{cloud ? "Provider" : "Machine / runtime"}
                        </span>
                        <select className={field + " truncate"} value={choice?.id ?? (plan ? "plan" : "")}
                          aria-label={cloud ? "Provider" : "Machine / runtime"} onChange={event => {
                            const next = choices.find(item => item.id === event.target.value);
                            if (next) chooseConnection(mode, next);
                          }}>
                          <option value="" disabled>{cloud ? "Choose a provider" : "Choose a runtime"}</option>
                          {localModel && <option value="plan" disabled>AI plan · {localModel.name}</option>}
                          {choices.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
                        </select>
                      </label>
                      {!cloud && planner}
                    </div>}
                  </Reveal>
                </>}
                {node && planner}
                <Reveal key={mode}>
                  {ready && <div className="space-y-3 px-1 pt-3 pb-1">
                    {tier && (
                      <div className="space-y-1 rounded-xl border border-border-strong p-3 leading-5">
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
                    {!node && <div role="status" className="rounded-xl bg-info-soft px-3 py-2.5 leading-5 [overflow-wrap:anywhere]">
                      <h3 className="font-semibold text-info">What to do next</h3>
                      <p>{guidance}</p>
                      {cloud && !draft.endpointUrl.trim() && !advanced && (
                        <button type="button" className="mt-1 rounded font-medium text-info underline" onClick={() => {
                          nextFocus.current = "endpoint";
                          setAdvanced(true);
                        }}>Set server address</button>
                      )}
                      {cloud && (!choice?.endpointUrl || customServer) && URL.canParse(draft.endpointUrl) &&
                        <p className="font-medium">Server · {new URL(draft.endpointUrl).host}</p>}
                    </div>}
                    {node ? extraFields : cloud ? apiKey : endpoint}
                    <div className={node ? "grid gap-3 sm:grid-cols-2" : ""}>
                      <label className="block">Default model
                        <input required className={field} list={list} maxLength={256} value={draft.defaultModel}
                          placeholder="Enter a model ID" onChange={(event) => edit({ defaultModel: event.target.value })} />
                      </label>
                      {node && fallback}
                      <datalist id={list}>{models?.map(model => <option key={model} value={model} />)}</datalist>
                    </div>
                    {node ? apiKey : (
                      <div className="border-t border-border pt-1">
                        <button type="button" aria-expanded={advanced} aria-label="Advanced options"
                          className="flex min-h-10 w-full items-center justify-between rounded-md font-medium text-fg-muted hover:text-fg"
                          onClick={() => {
                            if (cloud) setPlanning(false);
                            setAdvanced(!advanced);
                          }}>
                          Advanced options
                          <ChevronDown aria-hidden="true" className={advanced ? "size-4 rotate-180" : "size-4"} />
                        </button>
                        <Reveal>
                          {advanced && <div className="space-y-3 p-1">
                            {extraFields}
                            {fallback}
                            {cloud ? planner : apiKey}
                          </div>}
                        </Reveal>
                      </div>
                    )}
                    {(key || (node?.hasApiKey && !clearKey)) && /^http:\/\//i.test(draft.endpointUrl.trim()) &&
                      <p role="status" className="text-warn">HTTP sends the key in plaintext. Use HTTPS or a trusted private network.</p>}
                    {canEdit && <div className="flex flex-wrap items-center justify-end gap-2">
                      {node && <button type="button" className={secondary} disabled={dirty} onClick={() => void run("test", () => test(node))}>
                        <RefreshCw className={busy === "test" ? "size-3.5 animate-spin" : "size-3.5"} />
                        {busy === "test" ? "Testing…" : "Test Connection & Refresh Models"}
                      </button>}
                      {planning && <p className="mr-auto text-fg-muted">Use the plan or close the planner first.</p>}
                      <button type="submit" className={primary + " min-h-10 w-full sm:w-auto sm:min-w-28"}
                        disabled={!scope || planning || needsKeyChoice || (!!node && !dirty)}>
                        {busy === "save" ? "Saving…" : node ? "Save changes" : "Connect"}
                      </button>
                    </div>}
                  </div>}
                </Reveal>
              </fieldset>
            </form>
            {probe && <section ref={resultPanel} tabIndex={-1} className="space-y-2 rounded-xl bg-surface p-3 focus-visible:outline-2 focus-visible:outline-violet" aria-label="Last connection test">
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
