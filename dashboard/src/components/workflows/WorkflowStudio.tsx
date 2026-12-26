"use client";

import { Activity, useEffect, useRef, useState } from "react";
import { FlaskConical, Pause, Pencil, Play, Plus, Save, Trash2, Workflow as WorkflowIcon } from "lucide-react";
import { useDensity } from "@/components/platform/Density";
import { ToolSection } from "@/components/platform/ToolSection";
import { ApiError, apiFetch } from "@/lib/api-client";
import { signInHref } from "@/lib/action-call";
import type { Workflow, WorkflowInput, WorkflowRun } from "@/lib/workflows/types";
import { FlowCanvas, countSteps, newStep } from "./FlowCanvas";
import { scheduleLabel, TriggerEditor, WebhookSetup } from "./TriggerEditor";
import { RunHistory, RunTrace } from "./RunHistory";
import { WorkflowAgents } from "./WorkflowAgents";
import { openWorkflowTab, useWorkflowTab, WorkflowTabs } from "./WorkflowTabs";

interface Library { scope: string; workflows: Workflow[] }
const base = "/api/workflows";
const example = '{"priority":"high"}';
const initial: WorkflowInput = {
  name: "Morning check-in", trigger: { type: "cron", expression: "0 9 * * 1-5" }, steps: [newStep("internal")],
};

async function write<T>(path: string, body?: unknown, method = "POST"): Promise<T> {
  const response = await apiFetch(base + path, {
    method, redirect: "error", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return response.json();
}

export function workflowDraft({ name, trigger, steps }: WorkflowInput): WorkflowInput {
  const normalized = trigger.type === "email"
    ? { ...trigger, allowedSenders: trigger.allowedSenders.map(s => s.trim()).filter(Boolean) } : trigger;
  return { name, trigger: normalized, steps };
}

export function WorkflowStudio() {
  // Unmount the library, draft and history together if a later poll or action
  // detects a signed-out, demoted or switched account.
  const [denied, setDenied] = useState<number>();
  if (denied) return (
    <p role="alert" className="sy-card">
      {denied === 401 ? <>Your session expired. <a href={signInHref("/workflows")} className="underline">Sign in</a></>
        : <>This workflow is no longer available to you.{" "}
          <button type="button" className="sy-button" onClick={() => setDenied(undefined)}>Reload workflows</button></>}
    </p>
  );
  return <Editor onAccessLost={setDenied} />;
}

function Editor({ onAccessLost }: { onAccessLost: (status: number) => void }) {
  const simple = useDensity().mode === "simple";
  const tab = useWorkflowTab();
  const [library, setLibrary] = useState<Library>();
  const [id, setId] = useState("");
  const [draft, setDraft] = useState<WorkflowInput | null>(null);
  const [payload, setPayload] = useState(example);
  const sampleData = useRef<HTMLDetailsElement>(null);
  const [result, setResult] = useState<WorkflowRun>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const active = library?.workflows.find(flow => flow.id === id);
  const editor = draft ?? active ?? initial;
  const editing = !!draft || !active;
  const total = countSteps(editor.steps);
  const showExample = simple && library?.workflows.length === 0;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void apiFetch(base, { signal, cache: "no-store", redirect: "error" }).then(response => response.json()).then((data: Library) => {
      if (!signal.aborted) setLibrary(data);
    }).catch(error => {
      if (signal.aborted) return;
      if (error instanceof ApiError && [401, 403].includes(error.status)) onAccessLost(error.status);
      else setError("Could not load your workflows. Check your access and try again.");
    });
    return () => controller.abort();
  }, [reload, onAccessLost]);

  useEffect(() => {
    if (!draft) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [draft]);

  function select(nextId: string) {
    if (draft && !window.confirm("Discard your unsaved edits?")) return;
    setId(nextId);
    setDraft(null);
    setPayload(example);
    setResult(undefined);
    setError("");
    setNotice("");
  }

  function edit(changes: Partial<WorkflowInput>) {
    setDraft({ ...editor, ...changes });
    setResult(undefined);
    setNotice("");
    setError("");
  }

  function review(proposal: WorkflowInput, targetId: string) {
    if (draft && !window.confirm("Replace your unsaved edits with the agent’s draft?")) return;
    setId(targetId);
    setDraft(proposal);
    setPayload(example);
    setResult(undefined);
    setError("");
    setNotice("Review the agent’s draft. Fill in any destinations and check each step before saving.");
    openWorkflowTab("builder");
    document.getElementById("tab-builder")?.focus();
  }

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try { await action(); }
    catch (err) {
      if (err instanceof ApiError && [401, 403, 404].includes(err.status)) return onAccessLost(err.status);
      setError(err instanceof ApiError ? err.message : "The request could not finish. Check your connection and try again.");
    } finally { setBusy(false); }
  }

  function save(path: string, message: string, data?: unknown, method?: string) {
    void perform(async () => {
      const updated = await write<Workflow>(path, data, method);
      setLibrary(current => current && {
        ...current, workflows: [updated, ...current.workflows.filter(flow => flow.id !== updated.id)],
      });
      setId(updated.id);
      setDraft(null);
      setResult(undefined);
      setNotice(message);
    });
  }

  function remove() {
    if (!window.confirm("Delete this workflow and its run history? This cannot be undone.")) return;
    void perform(async () => {
      await write(`/${id}`, undefined, "DELETE");
      setLibrary(current => current && { ...current, workflows: current.workflows.filter(flow => flow.id !== id) });
      select("");
      setNotice("Workflow deleted.");
    });
  }

  function run(dryRun: boolean) {
    let input: unknown;
    try {
      input = JSON.parse(payload);
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error();
    } catch {
      setError("Enter one valid JSON object in the input data field.");
      if (sampleData.current) {
        sampleData.current.open = true;
        sampleData.current.querySelector("textarea")?.focus();
      }
      return;
    }
    if (!dryRun && (editing || active?.paused ||
      !window.confirm("Run the saved workflow now? This can contact services and send notifications."))) return;
    void perform(async () => {
      setResult(undefined);
      const trace = editing
        ? await write<WorkflowRun>("/dry-run", { workflow: workflowDraft(editor), payload: input })
        : await write<WorkflowRun>(`/${id}/run`, { dryRun, payload: input });
      setResult(trace);
      setNotice(`${trace.dryRun ? "Dry run" : "Live run"} ${trace.status}.`);
    });
  }

  const builder = (
    <Activity mode={tab === "builder" ? "visible" : "hidden"}>
      <fieldset className="min-w-0 space-y-4" disabled={busy || !library} aria-busy={busy}>
        <legend className="sr-only">Workflow controls</legend>
        <div className="flex flex-wrap items-end gap-3">
          {showExample ? (
            <p className="sy-enter min-w-44 flex-1 text-fg-muted">
              <strong className="block font-medium text-fg">Try your first automation.</strong>
              Choose when it starts, add a step and use Dry run to test it before you activate it.
            </p>
          ) : (
            <label className="sy-label mb-0 min-w-0 flex-1">{simple ? "Saved automations" : "Saved workflows"}
              <select className="sy-field" value={id} onChange={e => select(e.target.value)}>
                <option value="">{simple ? "New automation" : "New workflow"}</option>
                {library?.workflows.map(flow => (
                  <option key={flow.id} value={flow.id}>{flow.name} · {flow.paused ? "Paused" : "Active"}</option>
                ))}
              </select>
            </label>
          )}
          <button type="button" className="sy-button" onClick={() => select("")}>
            {showExample ? "Start over" : <><Plus size={16} aria-hidden /> New</>}
          </button>
          {active && !editing && (
            <>
              <button type="button" className="sy-button" onClick={() => edit(workflowDraft(active))}>
                <Pencil size={16} aria-hidden /> Edit
              </button>
              <button type="button" className="sy-button" onClick={() => save(
                `/${id}/${active.paused ? "resume" : "pause"}`, active.paused ? "Workflow resumed." : "Workflow paused.",
              )}>
                {active.paused ? <Play size={16} aria-hidden /> : <Pause size={16} aria-hidden />} {active.paused ? "Resume" : "Pause"}
              </button>
              <button type="button" className="sy-button" onClick={remove}><Trash2 size={16} aria-hidden /> Delete</button>
            </>
          )}
        </div>
        <div className="sy-stagger grid items-start gap-4 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
          <ToolSection id="workflow-editor" title="Flow canvas" className="sy-card">
            <div className="mb-4 flex flex-wrap items-center gap-2">
              <WorkflowIcon size={18} className="text-violet" aria-hidden />
              <h2 className="mr-auto font-semibold">{simple ? "Automation steps" : "Flow canvas"}</h2>
              <span className="sy-muted">{total} of 24 steps</span>
            </div>
            {editing ? (
              <div className="space-y-3">
                <label className="sy-label">{simple ? "Automation name" : "Workflow name"}
                  <input className="sy-field" maxLength={80} value={editor.name} onChange={e => edit({ name: e.target.value })} />
                </label>
                {active && <p className="sy-muted">Saving replaces the steps in {active.name}.</p>}
                {active && <p className="sy-muted">For privacy, enter destinations, messages and prompts again when editing.</p>}
                <TriggerEditor trigger={editor.trigger} change={trigger => edit({ trigger })} />
              </div>
            ) : (
              <div className="space-y-2">
                <p className="break-words"><strong>{active.name}</strong> · {active.paused ? "Paused" : "Active"}</p>
                {active.trigger.type === "cron" ? (
                  <p className="sy-muted">
                    {(simple ? scheduleLabel(active.trigger.expression) : undefined) ?? `Schedule · ${active.trigger.expression} UTC`}
                    {active.nextRun && <> · Next run <time dateTime={active.nextRun}>{new Date(active.nextRun).toLocaleString()}</time></>}
                  </p>
                ) : (
                  <WebhookSetup key={active.id} workflow={active} scope={library!.scope}
                    rotate={webhookSecret => save(`/${id}/rotate`, "Signing key replaced.", { webhookSecret })} />
                )}
              </div>
            )}
            {!total && <p role="status" className="sy-muted mt-3">Add a step to tell Switchyard what to do when this starts.</p>}
            <FlowCanvas steps={editor.steps} remaining={24 - total} change={editing ? steps => edit({ steps }) : undefined} />
            {editing && (
              <div className="mt-5 flex flex-wrap items-center gap-3">
                <button className="sy-primary" type="button" disabled={!total || !editor.name.trim()}
                  onClick={() => save(active ? `/${id}` : "", "Workflow saved.", workflowDraft(editor), active ? "PUT" : "POST")}>
                  <Save size={16} aria-hidden /> {active ? "Save changes" : "Save and activate"}
                </button>
                {active && <button type="button" className="sy-button" onClick={() => select(id)}>Cancel</button>}
              </div>
            )}
          </ToolSection>
          <div className="min-w-0 space-y-4">
            <ToolSection id="simulator" title="Dry-run simulator" className="sy-card space-y-3">
              <h2 className="flex items-center gap-2 font-semibold">
                <FlaskConical size={18} aria-hidden /> {simple ? "Test your automation" : "Simulator"}
              </h2>
              <p className="sy-muted">A dry run traces each step without contacting services. Use sample data without secrets.</p>
              <details ref={sampleData} open={!simple || !editing}>
                <summary className="font-medium">{payload === example ? "Sample data" : "Custom input"}</summary>
                <label className="sy-label mt-2">Input data (JSON)
                  <textarea className="sy-field font-mono" rows={3} spellCheck={false} autoComplete="off" value={payload}
                    onChange={e => { setPayload(e.target.value); setResult(undefined); setNotice(""); }} />
                </label>
              </details>
              <div className="flex flex-wrap gap-2">
                <button type="button" className="sy-button" onClick={() => run(true)}>Dry run</button>
                {!editing && <button type="button" className="sy-button" disabled={active.paused} onClick={() => run(false)}>
                  <Play size={16} aria-hidden /> Run live
                </button>}
              </div>
              {result && (
                <div className="sy-enter">
                  <h3 className="font-medium">{result.dryRun ? "Dry run" : "Live run"} · {result.status} · {result.durationMs} ms</h3>
                  <RunTrace run={result} />
                </div>
              )}
            </ToolSection>
            <ToolSection id="run-history" title="Run history" advanced>
              {active ? <RunHistory key={id} workflowId={id} refresh={result?.id} onAccessLost={onAccessLost} /> : (
                <p className="sy-card sy-muted">
                  {library?.workflows.length
                    ? "Choose a saved automation to see its test and live runs."
                    : "After you save an automation, its test and live runs appear here."}
                </p>
              )}
            </ToolSection>
          </div>
        </div>
      </fieldset>
    </Activity>
  );

  return (
    <div className="space-y-4 text-sm">
      <WorkflowTabs current={tab} />
      <div role="status" className="sy-muted empty:hidden">
        {busy ? "Working…" : !library && !error ? "Loading workflows…" : tab === "builder" && notice}
      </div>
      {error && <p role="alert" className="text-danger">{error}</p>}
      {!library && error && <button type="button" className="sy-button" onClick={() => {
        setError(""); setReload(n => n + 1);
      }}>Retry</button>}
      <div role="tabpanel" aria-labelledby="tab-agents" id="panel-agents" hidden={tab !== "agents"}>
        <Activity mode={tab === "agents" ? "visible" : "hidden"}>
          <ToolSection id="workflow-agents" title="Workflow agents">
            {library && <WorkflowAgents active={active} onReview={review} busy={busy} onAccessLost={onAccessLost} />}
          </ToolSection>
        </Activity>
      </div>
      <div role="tabpanel" aria-labelledby="tab-builder" id="panel-builder" hidden={tab !== "builder"}>
        {builder}
      </div>
    </div>
  );
}
