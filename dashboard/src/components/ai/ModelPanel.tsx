import { Activity, ArrowUpRight, Check, Cpu, KeyRound, Monitor, Network, Plus, RefreshCw, Search, Server, Terminal, Trash2 } from "lucide-react";
import type { ConnectionsView, Endpoint } from "@/lib/ai-connections/types";
import { Dialog } from "@/components/devices/shared";
import { EndpointForm, Guides } from "./EndpointForm";
import { effectiveModel, modelOptions, type ModelOption, type Project, type Scan } from "./model-options";
import type { ModelAction } from "./model-client";

export type Panel =
  | { type: "choose" }
  | { type: "connect" }
  | { type: "endpoint"; initial?: Endpoint }
  | { type: "test"; model: ModelOption; fromCard?: boolean }
  | { type: "select"; model: ModelOption; inherit?: boolean }
  | { type: "remove"; model: ModelOption };

type Props = {
  panel: Panel; view: ConnectionsView; project?: Project; scan?: Scan;
  busy: boolean; feedback: React.ReactNode; open: (panel: Panel) => void;
  close: () => void; run: (input: ModelAction) => void; refresh: () => void;
};

const icons = { endpoint: Monitor, server: Server, subscription: Terminal, device: Network, builtin: Cpu };

export function ModelIdentity({ model, featured = false }: { model: ModelOption; featured?: boolean }) {
  const Icon = icons[model.source];
  return <div className="flex min-w-0 flex-1 items-center gap-3.5 sm:gap-5">
    {featured
      ? <span className="grid size-11 shrink-0 place-items-center rounded-xl border border-brand/20 bg-brand-soft text-brand sm:size-14">
          <Icon size={25} strokeWidth={1.6} aria-hidden />
        </span>
      : <Icon className="size-5 shrink-0 text-fg-muted" aria-hidden />}
    <div className="min-w-0">
      {featured && <p className="text-[13px] font-medium text-brand">Workspace default</p>}
      <h3 className={featured ? "text-xl font-semibold tracking-tight sm:text-2xl" : "text-sm font-semibold"}>
        {model.name} {!featured && model.saved?.hasKey && <KeyRound className="inline size-3.5 text-fg-muted" aria-label="Key saved" />}
      </h3>
      <p className={featured ? "mt-1 text-[13px] text-fg-muted sm:text-sm" : "mt-0.5 text-xs text-fg-muted"}>{model.detail}</p>
      {model.unavailable && <p className="mt-1 text-sm text-warn">{model.unavailable}. Failed replies use built-in checks.</p>}
    </div>
  </div>;
}

function Choices({ view, project, scan, open, refresh }: Pick<Props, "view" | "project" | "scan" | "open" | "refresh">) {
  const { current, devices, saved, drivers, found, builtin } = modelOptions(view, project, scan);
  const workspace = effectiveModel(view, undefined, scan);

  function group(title: string, models: ModelOption[]) {
    return models.length > 0 && <section className="space-y-2">
      <h3 className="text-xs font-medium text-fg-muted">{title}</h3>
      {models.map(model => {
        const selected = current.id === model.id;
        const pin = selected && project && !project.id;
        return <div key={model.id} aria-current={selected || undefined}
          className="flex flex-wrap items-center gap-2 rounded-xl border border-border-strong px-3 py-2 aria-current:border-brand aria-current:bg-brand-soft">
          <div className="min-w-0 flex-[1_1_12rem] py-1">
            <ModelIdentity model={model} />
            {selected && <p className="mt-1 flex items-center gap-1 text-xs font-medium text-brand">
              <Check aria-hidden size={14} />{pin ? "Inherited" : "Selected"}
            </p>}
          </div>
          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            {model.saved && <button className="grid size-11 place-items-center rounded-lg text-fg-muted hover:bg-danger-soft hover:text-danger"
              aria-label={"Remove " + model.name} onClick={() => open({ type: "remove", model })}><Trash2 aria-hidden size={16} /></button>}
            {model.id !== "builtin" && !model.unavailable && <button className="sy-button min-h-11" aria-label={"Test " + model.name}
              onClick={() => open({ type: "test", model })}>Test</button>}
            {(!selected || pin) && !model.unavailable &&
              <button className="sy-button min-h-11" aria-label={(pin ? "Pin " : "Review ") + model.name}
                onClick={() => open({ type: "select", model })}>{pin ? "Pin here" : "Review"}</button>}
          </div>
        </div>;
      })}
    </section>;
  }

  return <>
    {project?.id && <button className="sy-button min-h-11 w-full flex-wrap" onClick={() => open({ type: "select", model: workspace, inherit: true })}>
      Follow workspace default <span className="min-w-0 text-fg-muted">{workspace.name}</span>
    </button>}
    {current.unavailable && !current.saved && current.source === "endpoint" && <ModelIdentity model={current} />}
    {group("Project computers", devices)}
    {group("Saved connections", saved)}
    {group("Server connections", drivers.filter(model => model.source === "server"))}
    {group("Subscriptions", drivers.filter(model => model.source === "subscription"))}
    {found.length > 0 && <section className="space-y-2">
      <h3 className="text-xs font-medium text-fg-muted">Found on the dashboard host</h3>
      {found.map(item => <button key={item.url + "#" + item.model} onClick={() => open({ type: "endpoint", initial: item })}
        className="flex min-h-11 w-full items-center gap-3 rounded-xl border border-border-strong p-3 text-left text-sm hover:bg-surface-hover">
        <Monitor size={18} className="shrink-0 text-brand" aria-hidden />
        <span className="min-w-0 flex-1">{item.model}<span className="block text-xs text-fg-muted">{item.name} · {item.url}</span></span>
        <ArrowUpRight aria-hidden className="size-4 shrink-0 text-fg-muted" />
      </button>)}
    </section>}
    {group("Dashboard only", [builtin])}
    <div className="flex flex-wrap justify-between gap-2">
      <button className="sy-button min-h-11" onClick={() => open({ type: "connect" })}><Plus size={16} aria-hidden />Connect model</button>
      <button className="sy-button min-h-11" onClick={refresh}><RefreshCw size={16} aria-hidden />Refresh settings</button>
    </div>
  </>;
}

function Review({ panel, project, run, open, close }: Pick<Props, "project" | "run" | "open" | "close"> &
  { panel: Extract<Panel, { model: ModelOption }> }) {
  const { model } = panel;
  const projectId = project?.projectId;
  const cost = model.source === "subscription" ? "Subscription limits and charges may apply. Only the configured account can use this CLI."
    : model.source === "device" ? "The computer may belong to another person." : "The provider may charge for this request.";
  const cancel = panel.type === "test" && panel.fromCard ? close : () => open({ type: "choose" });
  return <>
    <ModelIdentity model={model} />
    {model.saved && <p className="rounded-lg bg-surface p-3 font-mono text-xs">{model.saved.url}</p>}
    {panel.type === "remove" ? <>
      <p className="sy-muted">This removes the connection and its saved key across the workspace. Projects using it will switch to the built-in analyzer. The model stays on its host.</p>
      <div className="flex flex-wrap gap-2">
        <button className="sy-button min-h-11 text-danger" onClick={() => run({ action: "remove", id: model.id })}>Remove connection</button>
        <button className="sy-button min-h-11" onClick={cancel}>Cancel</button>
      </div>
    </> : panel.type === "test" ? <>
      <p className="sy-muted">Send one request for a short reply{project && <> for <strong>{project.name}</strong></>}. No project data is included. Your selection stays the same.</p>
      <p className="text-sm text-warn">{cost} Testing may use credits.</p>
      <div className="flex flex-wrap gap-2">
        <button className="sy-primary min-h-11" onClick={() => run({ action: "test", id: model.id, projectId })}>
          <Activity aria-hidden size={16} />Run test
        </button>
        <button className="sy-button min-h-11" onClick={cancel}>Cancel</button>
      </div>
    </> : <>
      <p className="sy-muted">{project
        ? <>Applies to new chats in <strong>{project.name}</strong>. {panel.inherit
          ? "Future workspace default changes will also apply." : "This project will keep its own model."}</>
        : "Applies to new chats in every project that follows the workspace default."}</p>
      {model.id === "builtin" ? <p className="sy-muted">Open-ended chat requires a connected model.</p> : <>
        <p className="sy-muted">This destination can receive editors’ and admins’ redacted questions, recent chat history and project details. Failed replies use built-in checks.</p>
        <p className="text-sm text-warn">{model.source === "endpoint" || model.source === "server" ? "The provider may charge per request." : cost}</p>
      </>}
      <div className="flex flex-wrap gap-2">
        <button className="sy-primary min-h-11" onClick={() => run({ action: "select", id: panel.inherit ? null : model.id, projectId })}>Confirm selection</button>
        <button className="sy-button min-h-11" onClick={cancel}>Cancel</button>
      </div>
    </>}
  </>;
}

export function ModelPanel({ panel, project, busy, open, close, feedback, run, view, scan, refresh }: Props) {
  const title = panel.type === "choose" ? (project ? "Model for " + project.name : "Workspace default")
    : panel.type === "connect" ? "Connect a model" : panel.type === "endpoint" ? "Add endpoint"
    : panel.type === "test" ? "Test connection?" : panel.type === "remove" ? "Remove connection?"
    : panel.inherit ? "Follow workspace default?" : "Use this model?";
  const discover = <div className="flex flex-wrap items-center gap-3">
    <p className="min-w-0 flex-[1_1_13rem] text-xs text-fg-muted">
      Check the dashboard host, configured endpoints and subscription tools{project && <> and find shared models for <strong>{project.name}</strong></>}. No chat prompt is sent.
    </p>
    <button className="sy-button min-h-11" onClick={() => run({ action: "discover", projectId: project?.projectId })}>
      <Search size={16} aria-hidden />Discover
    </button>
  </div>;

  return <Dialog key={panel.type} close={close} title={title}>
    <div className="space-y-4 wrap-anywhere">
      {feedback}
      {panel.type === "endpoint"
        ? <EndpointForm initial={panel.initial} busy={busy} close={() => open({ type: panel.initial ? "choose" : "connect" })}
            save={(fields, key) => run({ action: "connect", ...fields, key })} />
        : <fieldset disabled={busy} className="min-w-0 space-y-4">
          {panel.type === "connect" ? <>
            <button className="sy-button min-h-11 w-full justify-start p-3 text-left" aria-label="Add endpoint" onClick={() => open({ type: "endpoint" })}>
              <Plus size={18} className="shrink-0" aria-hidden />
              <span>Add endpoint<span className="block text-xs font-normal text-fg-muted">Ollama, OpenAI-compatible or Anthropic-compatible</span></span>
            </button>
            <p className="sy-muted">To find a nearby model, start Ollama, LM Studio, llama.cpp or vLLM on the dashboard host.</p>
            {discover}
            <Guides />
          </> : panel.type === "choose" ? <>
            {discover}
            <Choices {...{ view, project, scan, open, refresh }} />
          </> : <Review {...{ panel, project, run, open, close }} />}
        </fieldset>}
    </div>
  </Dialog>;
}
