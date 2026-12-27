"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Check, CircleAlert, Files, House, Loader2, Workflow, X } from "lucide-react";
import type { ProjectNode } from "@/lib/dokploy";
import { aiProviderLabels, type AiNode } from "@/lib/ai-node";
import type { ApplyResult, StepResult } from "@/lib/blueprint/types";
import { deployBlueprint, previewBlueprint, type BlueprintAiTarget, type DashboardBlueprintPreview, type DeploymentOptions } from "@/lib/blueprint-client";
import { ApiError } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { useDialogFocus } from "@/components/use-focus-trap";
import { inputCls } from "@/components/service/primitives";
import { BlueprintReview } from "@/components/BlueprintPreview";

const starters = [
  {
    title: "Inbound document pipeline + local AI",
    prompt: "Build an internal dashboard for inbound customer document transfers. Receive uploads and email, analyze them with Ollama on my Mac Mini, store status in Postgres and send Slack alerts on errors.",
    Icon: Files,
  },
  {
    title: "Home Jarvis + smart plugs + Plex",
    prompt: "Build a Home Jarvis system with local AI, Home Assistant, MQTT and Wi-Fi smart plugs. Start coffee at 9am, run Plex and give me an agent workspace for my repos.",
    Icon: House,
  },
];

type Operation = {
  steps: StepResult[];
  autoDeploy: boolean;
  result?: ApplyResult;
  error?: string;
};

function DeploymentProgress({ steps, autoDeploy, result, error }: Operation) {
  const failure = result?.error ?? error ?? (result && !result.ok ? "Deployment failed. Check the results before retrying." : null);
  return (
    <div className="space-y-4 overflow-y-auto overscroll-contain p-5">
      {failure ? (
        <p role="alert" className="text-sm font-medium text-[var(--color-danger)]">{failure}</p>
      ) : (
        <p role="status" className="text-sm font-medium">
          {result ? (autoDeploy ? "Deployment requested. Check service logs for startup status." : "Resources created.") : "Creating resources…"}
        </p>
      )}
      {!!result?.rollback?.length && (
        <section>
          <h3 className="mb-2 text-sm font-semibold">Rollback</h3>
          <ul className="list-disc space-y-1 pl-4">
            {result.rollback.map((note, index) => <li key={index}>{note}</li>)}
          </ul>
        </section>
      )}
      <ol aria-label="Deployment steps" aria-live="polite" className="space-y-2">
        {steps.map(({ action, label, status, error }, index) => (
          <li key={index} className="flex items-start gap-2 break-words">
            {status === "running" ? <Loader2 className="size-4 shrink-0 animate-spin" /> :
              status === "success" ? <Check className={`size-4 shrink-0 ${action === "deploy" ? "text-fg-muted" : "text-[var(--color-ok)]"}`} /> :
              <CircleAlert className="size-4 shrink-0 text-[var(--color-danger)]" />}
            {action === "deploy" && status === "success" ? <span>Requested</span> : <span className="sr-only">{status}</span>}
            <span>{label}{error && <span className="block text-[var(--color-danger)]">{error}</span>}</span>
          </li>
        ))}
      </ol>
      {!!result?.created.length && (
        <details>
          <summary className="cursor-pointer font-medium">Created resources ({result.created.length})</summary>
          <ul className="mt-2 space-y-1 break-all font-mono text-[var(--color-fg-muted)]">
            {result.created.map(({ resourceId, id }) => <li key={resourceId}>{resourceId} · {id}</li>)}
          </ul>
        </details>
      )}
      {result?.ok && !!result.postDeployNotes.length && (
        <section>
          <h3 className="mb-2 text-sm font-semibold">After deployment</h3>
          <ol className="list-decimal space-y-1.5 break-words pl-5">
            {result.postDeployNotes.map((note, index) => <li key={index} className="whitespace-pre-wrap">{note}</li>)}
          </ol>
        </section>
      )}
    </div>
  );
}

export function BlueprintDialog({ projects, aiNodes = [], initialEnvironmentId, onClose }: {
  projects: ProjectNode[];
  aiNodes?: AiNode[];
  initialEnvironmentId?: string;
  onClose: () => void;
}) {
  const [describe, setDescribe] = useState(true);
  const [prompt, setPrompt] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [model, setModel] = useState("");
  const [source, setSource] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [aiNodeId, setAiNodeId] = useState("");
  const [preview, setPreview] = useState<(DashboardBlueprintPreview & {
    target?: BlueprintAiTarget; connection?: Pick<AiNode, "endpointUrl" | "providerType" | "defaultModel">;
  }) | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const choices = aiNodes.flatMap((node) => {
    const project = projects.find((p) => p.projectId === node.projectId);
    const env = project?.environments.find((e) => e.environmentId === node.environmentId);
    return project && env ? [{ node, label: `${project.name} / ${env.name} · ${node.name}` }] : [];
  });
  const selected = choices.find(({ node }) => node.id === aiNodeId)?.node;
  const staleTarget = !!preview?.target && (!selected || selected.projectId !== preview.target.projectId ||
    selected.environmentId !== preview.target.environmentId || selected.endpointUrl !== preview.connection?.endpointUrl ||
    selected.providerType !== preview.connection?.providerType || selected.defaultModel !== preview.connection?.defaultModel);
  const needsImport = describe && selected?.providerType === "anthropic-compatible";
  const [operation, setOperation] = useState<Operation | null>(null);
  const titleId = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const edit = useCallback((message = "") => {
    setPreview(null);
    setError(message);
    title.current?.focus();
  }, []);
  const submitted = useRef(false);
  const busy = !!operation && !operation.result && !operation.error;
  const close = () => {
    if (busy) return;
    request.current?.abort();
    onClose();
  };
  const dialogRef = useDialogFocus<HTMLDivElement>(close);

  async function generate() {
    if (loading || request.current || needsImport || (aiNodeId && !selected)) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError("");
    try {
      const llm = endpoint.trim() ? { url: endpoint.trim(), model: model.trim() || undefined } : undefined;
      const target = selected && { projectId: selected.projectId, environmentId: selected.environmentId, aiNodeId: selected.id };
      const next = await previewBlueprint(describe ? { prompt, llm, ...target } : { blueprint: source, ...target }, controller.signal);
      if (controller.signal.aborted) return;
      const connection = selected && { endpointUrl: selected.endpointUrl, providerType: selected.providerType, defaultModel: selected.defaultModel };
      setPreview({ ...next, target, connection });
      title.current?.focus();
    } catch (failure) {
      if (controller.signal.aborted) return;
      setError(failure instanceof ApiError ? failure.message : "Could not load the preview. Check your connection and try again.");
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  async function apply(options: DeploymentOptions) {
    if (submitted.current || operation || !preview || staleTarget) return;
    submitted.current = true;
    const { autoDeploy } = options;
    setOperation({ steps: [], autoDeploy });
    title.current?.focus();
    try {
      const result = await deployBlueprint(preview.blueprint, options, (step) => {
        setOperation((current) => {
          if (!current) return current;
          const steps = [...current.steps];
          // Each step starts with a running event and finishes before the next.
          if (steps.at(-1)?.status === "running") steps.pop();
          steps.push(step);
          return { ...current, steps };
        });
      });
      setOperation({ steps: result.steps, result, autoDeploy });
    } catch (failure) {
      const error = failure instanceof ApiError ? failure.message :
        "Connection lost. Check the workspace for partially created resources before trying again.";
      setOperation((current) => current && { ...current, error });
    }
  }

  return (
    <>
      <div className="fixed inset-0 z-[60] bg-black/60 backdrop-blur-sm" onClick={close} />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={cn(
          "fixed left-1/2 top-1/2 z-[60] flex max-h-[92dvh] w-[94vw] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] text-xs shadow-2xl max-lg:[&_button]:min-h-10 max-lg:[&_button]:min-w-10",
          preview && !operation ? "max-w-5xl" : "max-w-xl",
        )}
      >
        <div className="flex items-center gap-3 border-b border-[var(--color-border)] px-5 py-3">
          <Workflow className="size-5 text-[var(--color-brand)]" />
          <h2 ref={title} tabIndex={-1} id={titleId} className="flex-1 text-base font-semibold outline-none">
            {operation ? "Blueprint deployment" : preview ? "Blueprint preview" : "Build from a description or blueprint"}
          </h2>
          <button type="button" aria-label="Close blueprint" disabled={busy} className="grid place-items-center rounded-lg p-2 hover:bg-[var(--color-surface)] disabled:opacity-40" onClick={close}>
            <X className="size-4" />
          </button>
        </div>
        {operation ? <DeploymentProgress {...operation} /> : preview ? (
          <BlueprintReview
            preview={preview} projects={projects} initialEnvironmentId={initialEnvironmentId} aiTarget={preview.target}
            staleTarget={staleTarget}
            onEdit={edit} onDeploy={apply}
          />
        ) : (
          <div className="space-y-4 overflow-y-auto overscroll-contain p-5">
            <div className="flex gap-1 rounded-lg border border-[var(--color-border-strong)] p-1">
              {["Describe in plain English", "Import JSON or YAML"].map((label, index) => (
                <button
                  key={label} disabled={loading} type="button" aria-pressed={describe === (index === 0)}
                  onClick={() => { setDescribe(index === 0); setError(""); }}
                  className="flex-1 rounded-md p-2 font-medium text-[var(--color-fg-muted)] hover:text-[var(--color-fg)] aria-pressed:bg-[var(--color-brand-soft)] aria-pressed:text-[var(--color-brand)]"
                >{label}</button>
              ))}
            </div>
            {describe && (
              <div className="grid gap-2 sm:grid-cols-2">
                {starters.map(({ title, prompt, Icon }) => (
                  <button
                    key={title} disabled={loading} type="button" onClick={() => { setPrompt(prompt); setError(""); }}
                    className="flex items-center gap-2 rounded-xl border border-[var(--color-border)] p-3 text-left font-medium hover:border-[var(--color-brand)] hover:bg-[var(--color-surface)]"
                  >
                    <Icon className="size-5 shrink-0 text-[var(--color-brand)]" /> {title}
                  </button>
                ))}
              </div>
            )}
            <label className="block space-y-2">
              <span className="font-medium">{describe ? "What would you like to deploy?" : "Paste a version 1 blueprint"}</span>
              <textarea
                data-autofocus
                value={describe ? prompt : source}
                onChange={(event) => { (describe ? setPrompt : setSource)(event.target.value); setError(""); }}
                disabled={loading}
                rows={describe ? 5 : 12}
                spellCheck={describe}
                className={cn(inputCls, !describe && "font-mono text-xs")}
                placeholder={describe ? "An API with Postgres, Redis and a background worker…" : "version: 1\nname: My site\n…"}
              />
            </label>
            {(choices.length > 0 || aiNodeId) && (
              <div className="space-y-1.5">
                <label className="block space-y-1.5">
                  <span className="font-medium">Local AI node for this stack</span>
                  <select
                    value={aiNodeId} disabled={loading} className={inputCls}
                    onChange={(event) => { setAiNodeId(event.target.value); setError(""); }}
                  >
                    <option value="">Use blueprint inputs</option>
                    {aiNodeId && !selected && <option value={aiNodeId} disabled>Node unavailable · choose another</option>}
                    {choices.map(({ node, label }) => (
                      <option key={node.id} value={node.id}>{label} · {aiProviderLabels[node.providerType]} · {node.defaultModel}</option>
                    ))}
                  </select>
                </label>
                {needsImport ? (
                  <p role="status" className="text-[var(--color-warn)]">
                    Choose Import JSON or YAML for an Anthropic-compatible client with an ANTHROPIC_BASE_URL input.
                  </p>
                ) : selected && (
                  <p className="break-words text-[var(--color-fg-muted)]">
                    Use <code>{selected.endpointUrl}</code> and <code>{selected.defaultModel}</code> in this node’s environment.
                    The saved key stays private. Supply credentials separately if required.
                  </p>
                )}
              </div>
            )}
            {describe && (
              <details className="space-y-2">
                <summary className="cursor-pointer font-medium">Use a different model endpoint for blueprint generation</summary>
                <p className="text-[var(--color-fg-muted)]">
                  Choose a trusted OpenAI-compatible server reachable from the dashboard. Only the description is sent. Server credentials stay private.
                </p>
                <label className="block space-y-1">
                  <span>Endpoint URL</span>
                  <input type="url" autoComplete="off" placeholder="http://mac-mini.local:11434/v1" className={inputCls}
                    value={endpoint} onChange={(event) => setEndpoint(event.target.value)} disabled={loading} />
                </label>
                <label className="block space-y-1">
                  <span>Model name (optional)</span>
                  <input placeholder="local-model" className={inputCls} disabled={loading || !endpoint.trim()}
                    value={model} onChange={(event) => setModel(event.target.value)} />
                </label>
              </details>
            )}
            <p className="text-[var(--color-fg-muted)]">
              {describe ? "Your configured model may receive this description. Leave credentials out and fill in inputs during preview." :
                "Use secret inputs for credentials. Review images, volumes and Compose files before deployment."}
            </p>
            {error && <p role="alert" className="break-words text-[var(--color-danger)]">{error}</p>}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-[var(--color-fg-muted)]">Previewing makes no changes.</span>
              <button
                type="button" onClick={() => void generate()} disabled={loading || needsImport || (!!aiNodeId && !selected) || !(describe ? prompt : source).trim()}
                className="inline-flex items-center gap-2 rounded-lg bg-[var(--color-brand-strong)] px-3 py-2 font-semibold text-white hover:bg-[var(--color-brand-deep)] disabled:opacity-40"
              >
                {loading && <Loader2 className="size-4 animate-spin" />} {loading ? "Building preview…" : "Preview blueprint"}
              </button>
            </div>
          </div>
        )}
      </div>
    </>
  );
}
