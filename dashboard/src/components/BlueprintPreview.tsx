"use client";

import { useEffect, useId, useState } from "react";
import { Background, Controls, MarkerType, Position, ReactFlow, type Edge, type Node } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Box, Copy, Database, Download, Loader2, Rocket } from "lucide-react";
import type { ProjectNode } from "@/lib/dokploy";
import type { BlueprintPlan, BlueprintPreview, PlannedResource } from "@/lib/blueprint/types";
import { previewBlueprint, type BlueprintAiTarget, type BlueprintInputs, type DashboardBlueprintPreview, type DeploymentOptions } from "@/lib/blueprint-client";
import { ApiError } from "@/lib/api-client";
import { isSecretLogKey } from "@/lib/log-secret-policy";
import { useTheme } from "@/components/ThemeProvider";
import { inputCls } from "@/components/service/primitives";

const button = "inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--color-border-strong)] px-2.5 py-2 text-xs font-medium hover:bg-[var(--color-surface)]";
const heading = "text-sm font-semibold";

function Architecture({ plan, onInspect }: { plan: BlueprintPlan; onInspect: (id: string) => void }) {
  const { theme } = useTheme();
  const id = useId();
  const nodes: Node[] = plan.resources.map((resource) => {
    const Icon = resource.source ? Box : Database;
    const role = resource.role ?? resource.kind;
    const color = resource.source ? "var(--color-brand)" : "var(--color-teal)";
    return {
      id: resource.id, position: resource.position,
      targetPosition: Position.Left, sourcePosition: Position.Right,
      ariaLabel: `Inspect ${resource.name} (${role})`, ariaRole: "button",
      style: { width: 176, background: "var(--color-surface)", color: "var(--color-fg)", borderColor: color, borderRadius: 12 },
      data: {
        label: (
          <div className="flex items-center gap-2 text-left">
            <Icon className="size-5 shrink-0" style={{ color }} aria-hidden />
            <div className="min-w-0">
              <div className="mb-1 truncate text-sm font-semibold">{resource.name}</div>
              <span className="rounded-full bg-[var(--color-bg)] px-2 py-0.5 text-xs font-medium" style={{ color }}>{role}</span>
            </div>
          </div>
        ),
      },
    };
  });
  const edges: Edge[] = plan.connections.map((wire, index) => ({
    id: String(index), source: wire.from, target: wire.to,
    label: wire.label ?? wire.envVar ?? wire.protocol,
    labelStyle: { fill: "var(--color-fg)", fontSize: 12 },
    labelBgStyle: { fill: "var(--color-surface)", stroke: "var(--color-border-strong)" },
    labelBgBorderRadius: 4,
    style: { stroke: "var(--color-fg-muted)", strokeWidth: 1.5 },
    markerEnd: { type: MarkerType.ArrowClosed, color: "var(--color-fg-muted)", width: 18, height: 18 },
  }));

  return (
    <section aria-label="Blueprint architecture">
      <div className="h-64 overflow-hidden rounded-xl border border-[var(--color-border)] sm:h-80">
        <ReactFlow
          id={id}
          nodes={nodes}
          edges={edges}
          onNodeClick={(_, node) => onInspect(node.id)}
          onKeyDown={(event) => {
            const element = event.target as HTMLElement;
            if ((event.key === "Enter" || event.key === " ") && element.classList.contains("react-flow__node") && element.dataset.id) {
              event.preventDefault();
              onInspect(element.dataset.id);
            }
          }}
          nodesDraggable={false}
          nodesConnectable={false}
          ariaLabelConfig={{ "node.a11yDescription.keyboardDisabled": "Press Enter or Space to inspect the resource." }}
          deleteKeyCode={null}
          edgesFocusable={false}
          colorMode={theme}
          fitView
          fitViewOptions={{ padding: 0.15, maxZoom: 1.1 }}
          minZoom={0.1}
          zoomOnScroll={false}
          preventScrolling={false}
          proOptions={{ hideAttribution: true }}
        >
          <Background gap={18} size={1.5} color="var(--color-canvas-dots)" bgColor="var(--color-bg)" />
          <div role="group" aria-label="Architecture controls"><Controls aria-label="" showInteractive={false} /></div>
        </ReactFlow>
      </div>
      {!!edges.length && (
        <details className="mt-2 text-[var(--color-fg-muted)]">
          <summary className="cursor-pointer">{edges.length} connection{edges.length === 1 ? "" : "s"}</summary>
          <ul className="mt-2 space-y-1 break-words">
            {plan.connections.map((wire, index) => (
              <li key={index}><code>{wire.from} → {wire.to}</code> {[wire.label, wire.protocol, wire.envVar].filter(Boolean).join(" · ")}</li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function ResourceDetails({ resource, id }: { resource: PlannedResource; id: string }) {
  const { name, source, dockerImage, port, healthCheck, domains, env, volumes, notes } = resource;
  return (
    <details id={id} className="break-words rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3">
      <summary className="cursor-pointer">
        <strong>{name}</strong> <span className="text-[var(--color-fg-muted)]"> · {resource.role ?? resource.kind}{port && ` · port ${port}`}</span>
        <span className="mt-1 block break-all font-mono text-[var(--color-fg-muted)]">
          {source?.type === "github" ? `${source.repo} @ ${source.branch ?? "main"}` :
            source?.type === "docker" ? source.image : source?.type === "compose" ? "Compose · expand to review YAML" : dockerImage}
        </span>
        {domains.map((domain, index) => (
          <span key={index} className="mt-1 block text-[var(--color-warn)]">
            Public · {domain.https ? "https" : "http"}://{domain.host}{domain.path} → port {domain.port ?? port}
          </span>
        ))}
        {volumes?.map((volume) => <span key={volume.mountPath} className="mt-1 block">Volume · {volume.name} → {volume.mountPath}</span>)}
      </summary>
      <div className="mt-3 space-y-2 border-t border-[var(--color-border)] pt-2">
        <p>Resource ID · <code>{resource.id}</code></p>
        {resource.databaseName && <p>Database · <code>{resource.databaseName}</code></p>}
        {resource.databaseUser && <p>Database user · <code>{resource.databaseUser}</code></p>}
        {healthCheck && <p>Health check · {healthCheck.path} on port {healthCheck.port ?? port} every {healthCheck.intervalSeconds}s</p>}
        {notes && <p>{notes}</p>}
        {!!env.length && (
          <dl className="grid gap-1 rounded-lg bg-[var(--color-code-bg)] p-2 font-mono">
            {env.map(({ key, value, secret }) => (
              <div key={key} className="flex flex-wrap gap-x-2 break-all">
                <dt className="text-[var(--color-fg-muted)]">{key}</dt>
                <dd>{secret ? <span className="text-[var(--color-brand)]">•••••••• secret</span> : value}</dd>
              </div>
            ))}
          </dl>
        )}
        {source?.type === "compose" && <pre tabIndex={0} aria-label="Compose YAML" className="max-h-72 overflow-auto rounded-lg bg-[var(--color-code-bg)] p-2">{source.yaml}</pre>}
      </div>
    </details>
  );
}

function Exports({ preview }: { preview: BlueprintPreview }) {
  const [notice, setNotice] = useState("");
  async function exportFile(format: "YAML" | "JSON", copy: boolean) {
    const text = format === "YAML" ? preview.yaml : JSON.stringify(preview.blueprint, null, 2);
    try {
      if (copy) {
        await navigator.clipboard.writeText(text);
        setNotice(`${format} copied.`);
      } else {
        const extension = format.toLowerCase();
        const link = document.createElement("a");
        const url = URL.createObjectURL(new Blob([text], { type: `application/${extension};charset=utf-8` }));
        link.href = url;
        link.download = `blueprint.${extension}`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 0);
        setNotice("");
      }
    } catch {
      setNotice(copy ? "Clipboard unavailable. Download the file instead." : "Could not download the file.");
    }
  }

  return (
    <div>
      <div className="flex flex-wrap gap-2">
        {(["YAML", "JSON"] as const).map((format) => (
          <div key={format} className="flex gap-1">
            <button type="button" className={button} onClick={() => void exportFile(format, true)}><Copy className="size-3.5" /> Copy {format}</button>
            <button type="button" className={button} onClick={() => void exportFile(format, false)} aria-label={`Export ${format}`} title={`Export ${format}`}><Download className="size-3.5" /></button>
          </div>
        ))}
      </div>
      <p role="status" className="mt-1 text-[var(--color-fg-muted)]">{notice || "Exports keep placeholders and omit your input values."}</p>
    </div>
  );
}

export function BlueprintReview({
  preview, projects, initialEnvironmentId, aiTarget, staleTarget, onEdit, onDeploy,
}: {
  preview: DashboardBlueprintPreview;
  projects: ProjectNode[];
  initialEnvironmentId?: string;
  aiTarget?: BlueprintAiTarget;
  staleTarget: boolean;
  onEdit: (message?: string) => void;
  onDeploy: (options: DeploymentOptions) => void;
}) {
  const { blueprint } = preview;
  const resourcePrefix = useId();
  const targets = projects.flatMap((project) => project.environments.map((environment) => ({
    projectId: project.projectId, environmentId: environment.environmentId, label: `${project.name} / ${environment.name}`,
  })));
  const [environmentId, setEnvironmentId] = useState(aiTarget?.environmentId ?? initialEnvironmentId ?? (targets.length === 1 ? targets[0].environmentId : ""));
  const target = targets.find((item) => item.environmentId === environmentId && (!aiTarget || item.projectId === aiTarget.projectId));
  const [autoDeploy, setAutoDeploy] = useState(true);
  const [inputs, setInputs] = useState<BlueprintInputs>(preview.aiInputs ?? {});
  const [review, setReview] = useState<{ inputs: BlueprintInputs; plan: BlueprintPlan; canApply: boolean; error?: string }>({
    inputs, plan: preview.plan, canApply: preview.canApply,
  });
  const { plan, canApply } = review;
  const error = staleTarget ? "The AI node changed or is unavailable. Go back and preview the blueprint again." : review.error;
  // A change invalidates the plan immediately, even during the debounce window.
  const pending = !staleTarget && review.inputs !== inputs;

  useEffect(() => {
    if (!pending) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const next = await previewBlueprint({ blueprint, inputs, ...aiTarget }, controller.signal);
        if (!controller.signal.aborted) setReview({ inputs, plan: next.plan, canApply: next.canApply });
      } catch (failure) {
        if (controller.signal.aborted) return;
        if (failure instanceof ApiError && ([401, 403, 404].includes(failure.status) || failure.code === "unavailable")) {
          onEdit(failure.message);
          return;
        }
        setReview((current) => ({
          ...current, inputs, error: failure instanceof ApiError ? failure.message : "Could not update the preview. Check your connection and try again.",
        }));
      }
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [blueprint, inputs, pending, aiTarget, onEdit]);

  function inspect(id: string) {
    const details = document.getElementById(resourcePrefix + id);
    if (details instanceof HTMLDetailsElement) {
      details.open = true;
      details.querySelector("summary")?.focus();
      details.scrollIntoView({ block: "nearest" });
    }
  }

  const ready = canApply === true && !pending && !error && plan.readyToDeploy && !!target;
  const warnings = [...new Set([...preview.plan.warnings, ...plan.warnings])];
  return (
    <>
      <div className="min-h-0 space-y-4 overflow-y-auto overscroll-contain p-4 sm:p-5">
        <div className="flex flex-wrap justify-between gap-3">
          <div className="min-w-0 flex-1 basis-64 break-words">
            <h3 className="text-lg font-semibold">{blueprint.name}</h3>
            <p className="mt-1 text-[var(--color-fg-muted)]">{blueprint.description}</p>
          </div>
          <Exports preview={preview} />
        </div>
        {warnings.map((warning) => <p key={warning} className="rounded-lg bg-[var(--color-warn-soft)] p-3 text-[var(--color-warn)]">{warning}</p>)}
        <Architecture plan={plan} onInspect={inspect} />
        <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_21rem]">
          <div className="min-w-0 space-y-3">
            <h4 className={heading}>Resources ({plan.resources.length})</h4>
            <div className="space-y-2">
              {plan.resources.map((resource) => <ResourceDetails key={resource.id} id={resourcePrefix + resource.id} resource={resource} />)}
            </div>
          </div>
          <div className="order-first min-w-0 space-y-4 lg:order-last">
            <label className="block">
              <span className={heading}>Project / environment</span>
              <select className={`${inputCls} mt-2`} disabled={!!aiTarget} value={target?.environmentId ?? ""} onChange={(event) => setEnvironmentId(event.target.value)}>
                <option value="" disabled>Select destination</option>
                {targets.map((item) => <option key={item.environmentId} value={item.environmentId}>{item.label}</option>)}
              </select>
            </label>
            {aiTarget && <p className="text-[var(--color-fg-muted)]">The selected AI node sets the destination and model inputs. Go back to change the node.</p>}
            {!targets.length && <p className="text-[var(--color-warn)]">Add an environment in Projects before deploying.</p>}
            {!!blueprint.inputs.length && (
              <fieldset className="space-y-3">
                <legend className={heading}>Inputs</legend>
                {blueprint.inputs.map((input) => {
                  const { key, label, type, required, description, placeholder } = input;
                  const sensitive = type === "secret" || (type === "string" && isSecretLogKey(key));
                  const value = String(Object.hasOwn(inputs, key) ? inputs[key] : input.default ?? "");
                  const change = (next: string) => setInputs((values) => ({
                    ...values, [key]: next && type === "boolean" ? next === "true" : next,
                  }));
                  return (
                    <label key={key} className="block space-y-1.5 break-words">
                      <span>{label} {required && <span className="text-[var(--color-fg-muted)]">(required)</span>}</span>
                      <code className="block break-all text-[var(--color-fg-subtle)]">{key}</code>
                      {type === "boolean" ? (
                        <select className={inputCls} required={required} value={value} onChange={(event) => change(event.target.value)}>
                          <option value="">Choose…</option><option value="true">Yes</option><option value="false">No</option>
                        </select>
                      ) : (
                        <input
                          type={sensitive ? "password" : type === "domain" || type === "string" ? "text" : type}
                          step={type === "number" ? "any" : undefined}
                          autoComplete={sensitive ? "new-password" : "off"}
                          readOnly={Object.hasOwn(preview.aiInputs ?? {}, key)}
                          value={value} placeholder={placeholder} required={required} className={inputCls}
                          onChange={(event) => change(event.target.value)}
                        />
                      )}
                      {description && <span className="block text-[var(--color-fg-muted)]">{description}</span>}
                    </label>
                  );
                })}
              </fieldset>
            )}
            {!!plan.generatedSecrets.length && (
              <div className="space-y-2">
                <h4 className={heading}>Generated secrets</h4>
                {plan.generatedSecrets.map(({ resourceId, key, bytes }, index) => (
                  <p key={index} className="break-all font-mono">{resourceId}.{key} <span className="text-[var(--color-brand)]">{`<generated-secret:${bytes}>`}</span></p>
                ))}
              </div>
            )}
            <details>
              <summary className="cursor-pointer font-semibold">Provisioning steps ({plan.steps.length})</summary>
              <ol className="mt-2 list-decimal space-y-1 pl-5">
                {plan.steps.map((step, index) => <li key={index}>{step.label}</li>)}
              </ol>
            </details>
            {!!plan.postDeployNotes.length && (
              <div>
                <h4 className={heading}>After deployment</h4>
                <ul className="mt-2 list-disc space-y-1.5 break-words pl-4 text-[var(--color-fg-muted)]">
                  {plan.postDeployNotes.map((note, index) => <li key={index} className="whitespace-pre-wrap">{note}</li>)}
                </ul>
              </div>
            )}
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3 border-t border-[var(--color-border)] p-4">
        {error && !pending && <p role="alert" className="w-full break-words text-[var(--color-danger)]">{error}</p>}
        <button type="button" className={button} onClick={() => onEdit()}>Back</button>
        <span role="status" className="mr-auto inline-flex min-w-0 items-center gap-1 break-words text-[var(--color-fg-muted)]">
          {pending ? <><Loader2 className="size-3.5 animate-spin" /> Updating preview…</> :
            error ? "Preview out of date" : !canApply ? "Preview only. Editor access is required to create resources." :
            plan.missingInputs.length ? `${plan.missingInputs.length} required · ${plan.missingInputs[0]}${plan.missingInputs.length > 1 ? "…" : ""}` :
            !target ? "Select a destination" : ready ? "Ready to deploy" : "Check your inputs"}
        </span>
        <label className="flex items-center gap-2">
          <input type="checkbox" disabled={!canApply} checked={autoDeploy} onChange={(event) => setAutoDeploy(event.target.checked)} /> Deploy after creation
        </label>
        <button
          type="button"
          disabled={!ready}
          onClick={() => {
            if (ready && target) onDeploy({ projectId: target.projectId, environmentId: target.environmentId, ...aiTarget, inputs, autoDeploy });
          }}
          className="inline-flex items-center gap-2 rounded-lg bg-[var(--color-brand-strong)] px-3 py-2 font-semibold text-white hover:bg-[var(--color-brand-deep)] disabled:opacity-40"
        >
          <Rocket className="size-4" /> {autoDeploy ? "Deploy Blueprint" : "Create resources"}
        </button>
      </div>
    </>
  );
}
