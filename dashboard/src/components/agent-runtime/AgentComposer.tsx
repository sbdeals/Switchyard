import { useId, useRef, useState } from "react";
import { ArrowRight, ArrowUp, Blocks, Ellipsis, ListTree, Rocket, RotateCw, Square, Stethoscope, Wrench } from "lucide-react";
import { legacyToolName, toolPermission, type AgentSettings } from "@/lib/agent-runtime/preferences-types";
import type { AgentDriverId, MutationKind, TurnRequest } from "@/lib/agent-runtime/types";
import type { UnifiedContextSnapshot } from "@/lib/context-graph/types";
import { AgentToolPicker } from "./AgentToolPicker";
import { actionRequest, canChange, sharedVariables, targetService, templateIdPattern, variableNamePattern } from "./agent-composer-actions";

interface Props {
  graph: UnifiedContextSnapshot;
  projectName: string;
  environmentLabel: (id: string) => string;
  settings: AgentSettings;
  driverId?: AgentDriverId;
  disabled: boolean;
  onTurn: (request: TurnRequest) => Promise<boolean>;
  onStop?: () => void;
  suggestedServiceIds?: readonly string[];
}

const operations = {
  "service.restart": {
    label: "Restart service", icon: RotateCw, review: "Review restart", run: "Restart",
    impact: "Stops and starts the service. Customers may briefly lose access.",
  },
  "service.deploy": {
    label: "Deploy service", icon: Rocket, review: "Review deployment", run: "Deploy",
    impact: "Replaces the running workload using the current settings and shared variables.",
  },
  "env.update": {
    label: "Set shared variable", icon: ListTree, review: "Review variable", run: "Save reference on",
    impact: "Sets or replaces a service variable with a shared reference. Deploy separately to use it.",
  },
  "blueprint.apply": {
    label: "Add template", icon: Blocks, review: "Review template", run: "Add template",
    impact: "Creates a Compose service with the template’s default variables, mounts and domains. Leaves it stopped.",
  },
};

const secondary = "sy-button border-border-strong bg-surface-hover text-[13px] hover:bg-border disabled:opacity-50";
type Panel = { tools?: true; action?: MutationKind; target?: string; context?: string };

export function AgentComposer({ graph, settings, driverId, projectName, environmentLabel, disabled, suggestedServiceIds, onStop, onTurn }: Props) {
  const [draft, setDraft] = useState("");
  const [panel, setPanel] = useState<Panel | null>(null);
  const actionsButton = useRef<HTMLButtonElement>(null);
  const toolsButton = useRef<HTMLButtonElement>(null);
  const sending = useRef(false);
  const panelId = useId();
  const locked = disabled || !!onStop;
  const actions = (Object.keys(operations) as MutationKind[]).filter(kind => canChange(settings, kind));
  const immediateRestart = toolPermission(settings, legacyToolName("service.restart")) === "allow";
  const suggested = actions.includes("service.restart") && suggestedServiceIds?.length === 1
    ? targetService(graph, suggestedServiceIds[0]) : undefined;
  // Never promote a draft opened for review into an immediate action after settings change.
  const context = JSON.stringify([graph.scope, graph.graphRevision, driverId, settings.access, settings.canEdit, settings.revision, settings.toolRules]);
  const action = panel?.context === context && panel.action && actions.includes(panel.action) ? panel.action : undefined;

  function closeActions() {
    setPanel(null);
    // The picker replaces the disabled chat controls on narrow screens.
    const button = (panel?.tools ? toolsButton : actionsButton).current;
    if (button) requestAnimationFrame(() => button.focus());
  }

  async function send(request: TurnRequest) {
    if (locked || sending.current) return;
    sending.current = true;
    try {
      if (await onTurn(request)) {
        if (request.kind === "ask" && !request.tool) setDraft("");
        setPanel(null);
      }
    } finally {
      sending.current = false;
    }
  }

  return (
    <div className="mx-3 mt-1.5 mb-3 min-w-0 shrink-0 space-y-2.5 sm:mx-6 sm:mb-5"
      data-escape-handled={panel ? true : undefined}
      onKeyDown={event => {
        if (panel && event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          closeActions();
        }
      }}>
      {suggested && !panel && !locked && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          <button type="button" className={secondary + " min-w-0 max-w-full"} onClick={() => {
            const selection = { action: "service.restart", serviceId: suggested.serviceId } as const;
            if (immediateRestart) return setPanel({ action: selection.action, target: selection.serviceId, context });
            const request = actionRequest(graph, settings, selection);
            if (request) void send(request);
          }}>
            {immediateRestart ? <>Restart <bdi className="truncate">{suggested.name || suggested.serviceId}</bdi>…</> : "Review restart"}
            <ArrowRight aria-hidden className="size-4 shrink-0" />
          </button>
          <span className="min-w-0 max-w-full truncate text-xs text-fg-muted">
            {!immediateRestart && <><bdi>{suggested.name || suggested.serviceId}</bdi> · </>}<bdi>{environmentLabel(suggested.environmentId)}</bdi>
          </span>
        </div>
      )}
      {panel?.tools && (
        <AgentToolPicker key={context} id={panelId} graph={graph} settings={settings} projectName={projectName}
          environmentLabel={environmentLabel} disabled={locked} close={closeActions} send={send} />
      )}
      {panel && !panel.tools && (
        <fieldset id={panelId} key={action ?? "actions"} disabled={locked} aria-label="Agent actions"
          className="max-h-[min(45dvh,calc(100cqh-16rem))] min-w-0 space-y-2 overflow-y-auto overscroll-contain rounded-2xl border border-border-strong bg-surface p-3 text-sm wrap-anywhere">
          <div className="flex items-center justify-between gap-2">
            <strong className="font-medium">{action ? operations[action].label : "Actions"}</strong>
            <button type="button" autoFocus onClick={closeActions}
              className="min-h-9 rounded-lg px-2 text-fg-muted hover:bg-surface-hover hover:text-fg">Cancel</button>
          </div>
          {action ? (
            <ActionEditor graph={graph} projectName={projectName} environmentLabel={environmentLabel} settings={settings}
              action={action} initialTarget={panel.target} send={send} />
          ) : (
            <>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={secondary} onClick={() => void send({ kind: "diagnose" })}>
                  <Stethoscope aria-hidden className="size-4" /> Diagnose issues
                </button>
                {actions.map(kind => {
                  const { label, icon: Icon } = operations[kind];
                  return (
                    <button type="button" className={secondary} key={kind} onClick={() => setPanel({ action: kind, context })}
                      disabled={kind === "blueprint.apply" ? !graph.scope.environmentId : !graph.services.length}>
                      <Icon aria-hidden className="size-4" /> {label}
                    </button>
                  );
                })}
              </div>
              {actions.includes("blueprint.apply") && !graph.scope.environmentId &&
                <p className="text-xs text-fg-muted">Choose one environment to add a template.</p>}
            </>
          )}
        </fieldset>
      )}
      <form autoComplete="off" data-picker={panel?.tools && !onStop ? true : undefined}
        className="flex min-h-[58px] min-w-0 items-center gap-1 rounded-2xl border border-border-control bg-surface-hover py-2 pr-3 pl-3 focus-within:border-brand max-sm:data-[picker]:hidden sm:min-h-16 sm:gap-2 sm:pl-[18px]"
        onSubmit={event => {
          event.preventDefault();
          const prompt = draft.trim();
          if (!panel && prompt && prompt.length <= 4096) void send({ kind: "ask", prompt });
        }}>
        <textarea aria-label="Message to agent" placeholder={`Ask ${settings.name} about ${projectName}…`}
          maxLength={4096} disabled={locked || !!panel} rows={1} value={onStop ? "" : draft} onChange={event => setDraft(event.target.value)}
          className="max-h-[25dvh] min-h-10 min-w-0 flex-1 resize-none bg-transparent py-2 text-base leading-6 [field-sizing:content] placeholder-shown:truncate placeholder:text-fg-muted focus-visible:outline-none disabled:max-h-10 disabled:truncate sm:text-[15px]"
          onKeyDown={event => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            event.preventDefault();
            if (!event.repeat) event.currentTarget.form?.requestSubmit();
          }} />
        <button type="button" ref={toolsButton} title="Browse tools" aria-label="Agent tools"
          aria-controls={panel?.tools ? panelId : undefined} aria-expanded={!!panel?.tools} disabled={locked}
          onClick={() => setPanel(panel?.tools ? null : { tools: true })}
          className="flex h-10 min-w-10 shrink-0 items-center justify-center gap-1.5 rounded-lg text-sm font-medium text-fg-muted hover:bg-border hover:text-fg aria-expanded:bg-border aria-expanded:text-fg sm:px-2">
          <Wrench aria-hidden className="size-4" /><span className="hidden sm:inline">Tools</span>
        </button>
        <button type="button" ref={actionsButton} title="Agent actions" aria-label="Agent actions"
          aria-controls={panel && !panel.tools ? panelId : undefined} aria-expanded={!!panel && !panel.tools} disabled={locked}
          onClick={() => setPanel(panel && !panel.tools ? null : {})}
          className="grid size-10 shrink-0 place-items-center rounded-lg text-fg-muted hover:bg-border hover:text-fg aria-expanded:bg-border">
          <Ellipsis aria-hidden className="size-5" />
        </button>
        {onStop ? (
          <button key="stop" type="button" className={secondary} onClick={event => {
            // Stopping re-enables Send during this click. It must never submit the restored draft.
            event.preventDefault();
            onStop();
          }}>
            <Square aria-hidden className="size-3.5 fill-current" /> Stop
          </button>
        ) : (
          <button key="send" type="submit" aria-label="Send message" title="Send message" disabled={locked || !!panel || !draft.trim()}
            className="grid size-10 shrink-0 place-items-center rounded-[10px] bg-brand text-bg enabled:hover:brightness-110 disabled:opacity-50">
            <ArrowUp aria-hidden className="size-5" />
          </button>
        )}
      </form>
    </div>
  );
}

function ActionEditor({ graph, projectName, environmentLabel, settings, action, initialTarget, send }:
  Pick<Props, "graph" | "projectName" | "environmentLabel" | "settings"> & {
    action: MutationKind; initialTarget?: string; send: (request: TurnRequest) => void;
  }) {
  const [serviceId, setServiceId] = useState(initialTarget ?? "");
  const [envKey, setEnvKey] = useState("");
  const [reference, setReference] = useState("");
  const [templateId, setTemplateId] = useState("");
  const service = targetService(graph, serviceId);
  const references = sharedVariables(service);
  const template = action === "blueprint.apply";
  const environmentId = template ? graph.scope.environmentId : service?.environmentId;
  const { impact, review, run } = operations[action];
  const request = actionRequest(graph, settings, { action, serviceId, envKey, reference, templateId });
  const immediate = toolPermission(settings, legacyToolName(action)) === "allow";
  const invalidTemplate = !!templateId && !templateIdPattern.test(templateId);
  const invalidVariable = !!envKey && !variableNamePattern.test(envKey);
  const target = template ? request?.templateId : service?.name || service?.serviceId;

  return (
    <>
      {template ? (
        <input className="sy-field text-base sm:text-sm" placeholder="Dokploy template ID" aria-label="Dokploy template ID" aria-invalid={invalidTemplate}
          maxLength={128} autoComplete="off" value={templateId} onChange={event => setTemplateId(event.target.value)} />
      ) : (
        <select className="sy-field text-base sm:text-sm" aria-label="Target service" value={service?.serviceId ?? ""} onChange={event => {
          setServiceId(event.target.value);
          setEnvKey("");
          setReference("");
        }}>
          <option value="">Choose service</option>
          {graph.services.map(item => (
            <option key={item.serviceId} value={item.serviceId}>{item.name} · {environmentLabel(item.environmentId)} · {item.serviceId}</option>
          ))}
        </select>
      )}
      {action === "env.update" && service && (
        <div className="grid gap-2 sm:grid-cols-2">
          <input className="sy-field text-base sm:text-sm" aria-label="Service variable name" placeholder="Service variable name" maxLength={128}
            aria-invalid={invalidVariable} autoComplete="off" spellCheck={false} value={envKey} onChange={event => setEnvKey(event.target.value)} />
          <select className="sy-field text-base sm:text-sm" aria-label="Shared variable" value={reference} onChange={event => setReference(event.target.value)}>
            <option value="">{references.length ? "Choose shared variable" : "No shared variables"}</option>
            {references.map(({ scope, key }) => <option key={`${scope}.${key}`} value={`${scope}.${key}`}>{scope}.{key}</option>)}
          </select>
        </div>
      )}
      {invalidVariable && <p role="status" className="text-xs text-warn">Enter a name like DATABASE_URL. Keep the value private.</p>}
      {invalidTemplate && <p role="status" className="text-xs text-warn">Use only letters, digits, hyphens and underscores in the template ID.</p>}
      {environmentId && (
        <p className="text-xs text-fg-muted">
          <bdi>{projectName}</bdi> / <bdi>{environmentLabel(environmentId)}</bdi> ({environmentId})
          {service && <> / <bdi>{service.name}</bdi> ({service.serviceId})</>}
        </p>
      )}
      <p className="text-[13px] leading-5">{impact}{" "}
        {immediate ? <strong className="text-warn">Runs immediately.</strong> : "You’ll review the change before it runs."}
      </p>
      <button type="button" disabled={!request} onClick={() => request && send(request)}
        className={immediate ? "sy-button max-w-full border-warn bg-warn-soft text-warn" : "sy-primary"}>
        {immediate ? target ? <>{run} <bdi>{target}</bdi></> : operations[action].label : review}
      </button>
    </>
  );
}
