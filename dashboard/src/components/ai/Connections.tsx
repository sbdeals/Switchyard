"use client";

import { useEffect, useRef, useState } from "react";
import { Activity, CheckCircle2, ChevronDown, CircleAlert, Folder, Info, Loader2, Plus } from "lucide-react";
import { ApiError } from "@/lib/api-client";
import type { ConnectionsView } from "@/lib/ai-connections/types";
import { ModelIdentity, ModelPanel, type Panel } from "./ModelPanel";
import { effectiveModel, type Scan } from "./model-options";
import { readModels, updateModels, modelError, type ModelAction } from "./model-client";

const progress = {
  discover: "Looking for models…", test: "Waiting for a short reply…",
  select: "Saving selection…", connect: "Saving connection…", remove: "Removing connection…",
};

export function Connections() {
  const [view, setView] = useState<ConnectionsView>();
  const [scan, setScan] = useState<Scan>();
  const [projectId, setProjectId] = useState<string>();
  const [panel, setPanel] = useState<Panel>();
  const [pending, setPending] = useState("Loading model settings…");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [generation, setGeneration] = useState(0);
  const active = useRef<AbortController | null>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const project = view?.projects.find(item => item.projectId === projectId);
  const busy = !!pending;

  // Opening Models reads saved preferences only. Discovery is an explicit action.
  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    readModels(AbortSignal.any([signal, AbortSignal.timeout(15_000)])).then(setView).catch(cause => {
      if (!signal.aborted) setError(modelError(cause));
    }).finally(() => {
      if (signal.aborted) return;
      active.current = null;
      setPending("");
    });
    return () => { active.current?.abort(); active.current = null; };
  }, [generation]);

  useEffect(() => {
    if (!panel && !busy && trigger.current) {
      trigger.current.focus();
      trigger.current = null;
    }
  }, [panel, busy]);

  function open(next: Panel, scope?: string) {
    if (!panel) {
      trigger.current = document.activeElement as HTMLElement;
      setProjectId(scope);
    }
    setError("");
    setNotice("");
    setPanel(next);
  }

  function close() {
    setError("");
    setNotice("");
    setPanel(undefined);
  }

  function refresh() {
    if (active.current) return;
    close();
    setView(undefined);
    setScan(undefined);
    setPending("Loading model settings…");
    setGeneration(n => n + 1);
  }

  async function run(input: ModelAction) {
    if (active.current || !view || !panel || (projectId && !project)) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setPending(progress[input.action]);
    setError("");
    setNotice("");
    try {
      // A shared device can take up to two minutes to answer.
      const timeout = AbortSignal.timeout(input.action === "test" ? 135_000 : 30_000);
      const result = await updateModels(AbortSignal.any([signal, timeout]), input);
      if (signal.aborted) return;
      if (result.view) setView(result.view);
      if (result.scan) setScan(result.scan);
      if (projectId && result.view && !result.view.projects.some(item => item.projectId === projectId)) {
        setPanel(undefined);
        setError("This project is no longer available.");
        return;
      }
      const done = input.action === "select" || (panel.type === "test" && panel.fromCard);
      setPanel(current => !current || done ? undefined : { type: "choose" });
      setNotice(result.notice);
    } catch (cause) {
      if (signal.aborted) return;
      // Do not keep displaying stale settings after a permission change or
      // an ambiguous write. Always reload before repeating such a request.
      const denied = cause instanceof ApiError && [401, 403].includes(cause.status);
      const write = input.action !== "test" && input.action !== "discover";
      if (denied || (write && !(cause instanceof ApiError && [400, 409].includes(cause.status)))) {
        setView(undefined);
        setScan(undefined);
        setPanel(undefined);
      }
      setError(modelError(cause, input.action));
    } finally {
      if (!signal.aborted) {
        active.current = null;
        setPending("");
      }
    }
  }

  const model = view && effectiveModel(view, undefined, scan);
  const feedback = <>
    {pending && <p role="status" className="sy-status flex items-center gap-2 text-sm text-fg-muted"><Loader2 className="size-4 animate-spin" aria-hidden />{pending}</p>}
    {notice && <p role="status" className="sy-status flex items-center gap-2 text-sm text-ok"><CheckCircle2 className="size-4 shrink-0" aria-hidden />{notice}</p>}
    {error && <p role="alert" className="sy-status flex items-start gap-2 text-sm text-danger"><CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />{error}</p>}
  </>;

  return <div className="min-w-0 space-y-5 wrap-anywhere sm:space-y-7">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-semibold tracking-tight sm:text-lg">Models</h2>
      <button className="sy-primary min-h-11 bg-brand text-bg enabled:hover:bg-brand/90" disabled={busy || !view}
        onClick={() => open({ type: "connect" })}>
        <Plus size={16} aria-hidden />Connect model
      </button>
    </div>
    {!panel && feedback}
    {!view && !busy && <button className="sy-button min-h-11" onClick={refresh}>Refresh settings</button>}
    {view && model && <>
      <section aria-label="Workspace default" className="sy-card flex flex-col gap-4 rounded-2xl border-border bg-surface p-[18px] sm:flex-row sm:items-center sm:p-6">
        <ModelIdentity model={model} featured />
        <div className="flex shrink-0 flex-wrap gap-2 whitespace-nowrap">
          {model.id !== "builtin" && !model.unavailable && <button className="sy-button min-h-11 flex-1 border-border-strong bg-transparent sm:flex-none"
            disabled={busy} onClick={() => open({ type: "test", model, fromCard: true })}>
            <Activity size={16} aria-hidden />Test
          </button>}
          <button className="sy-button min-h-11 flex-1 border-border-strong bg-surface-hover enabled:hover:bg-border sm:flex-none" disabled={busy}
            onClick={() => open({ type: "choose" })}>
            Change <ChevronDown size={14} aria-hidden />
          </button>
        </div>
      </section>
      <div>
        {view.projects.length > 0 && <section aria-labelledby="project-models">
          <h3 id="project-models" className="mb-3 text-sm font-medium">Project settings</h3>
          <ul className="divide-y divide-border rounded-2xl border border-border bg-surface">
            {view.projects.map(item => {
              const choice = effectiveModel(view, item, scan);
              return <li key={item.projectId} className="flex items-center gap-3 p-4 sm:gap-4 sm:px-6 sm:py-5">
                <span className="grid size-9 shrink-0 place-items-center rounded-xl border border-border bg-surface-hover text-fg-muted sm:size-11">
                  <Folder size={18} aria-hidden />
                </span>
                <div className="min-w-0 flex-1">
                  <h4 className="text-sm font-semibold">{item.name}</h4>
                  <p className="mt-1 text-[13px] text-fg-muted">
                    {item.id ? <>Pinned to {choice.name} · {choice.detail}</> : <>Uses {model.name} by default</>}
                  </p>
                  {item.id && choice.unavailable && <p className="text-xs text-warn">{choice.unavailable}. Failed replies use built-in checks.</p>}
                </div>
                <button className="sy-button min-h-11 border-border-strong bg-transparent" disabled={busy}
                  aria-label={(item.id ? "Edit model for " : "Override model for ") + item.name}
                  onClick={() => open({ type: "choose" }, item.projectId)}>{item.id ? "Edit" : "Override"}</button>
              </li>;
            })}
          </ul>
        </section>}
        <p className="mt-4 flex items-center gap-2 text-[13px] text-fg-muted">
          <Info size={15} className="shrink-0" aria-hidden />Changes apply to new chats.
        </p>
      </div>
      {panel && <ModelPanel {...{ panel, view, project, scan, busy, feedback, open, close, run, refresh }} />}
    </>}
  </div>;
}
