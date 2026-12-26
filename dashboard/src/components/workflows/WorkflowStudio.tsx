"use client";

import { useEffect, useState } from "react";
import { FlaskConical, Pause, Pencil, Play, Plus, Save, Trash2, Workflow as WorkflowIcon } from "lucide-react";
import { ApiError, apiFetch } from "@/lib/api-client";
import { signInHref } from "@/lib/action-call";
import type { Workflow, WorkflowInput, WorkflowRun } from "@/lib/workflows/types";
import { FlowCanvas, countSteps, newStep } from "./FlowCanvas";
import { TriggerEditor, WebhookSetup } from "./TriggerEditor";
import { RunHistory, RunTrace } from "./RunHistory";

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
  const [library, setLibrary] = useState<Library>();
  const [id, setId] = useState("");
  const [draft, setDraft] = useState<WorkflowInput | null>(null);
  const [payload, setPayload] = useState(example);
  const [result, setResult] = useState<WorkflowRun>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const active = library?.workflows.find(flow => flow.id === id);
  const editor = draft ?? active ?? initial;
  const editing = !!draft || !active;
  const total = countSteps(editor.steps);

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
    } catch { setError("Enter one valid JSON object in the simulator."); return; }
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

  return (
    <div className="space-y-4 text-sm">
      <div role="status" className="sy-muted">{busy ? "Working…" : !library && !error ? "Loading workflows…" : notice}</div>
      {error && <p role="alert" className="text-danger">{error}</p>}
      {!library && error && <button type="button" className="sy-button" onClick={() => {
        setError(""); setReload(n => n + 1);
      }}>Retry</button>}
      <fieldset className="min-w-0 space-y-4" disabled={busy || !library} aria-busy={busy}>
        <legend className="sr-only">Workflow controls</legend>
        <div className="flex flex-wrap items-end gap-3">
          <label className="sy-label min-w-0 flex-1">Saved workflows
            <select className="sy-field" value={id} onChange={e => select(e.target.value)}>
              <option value="">New workflow</option>
              {library?.workflows.map(flow => (
                <option key={flow.id} value={flow.id}>{flow.name} · {flow.paused ? "Paused" : "Active"}</option>
              ))}
            </select>
          </label>
          <button type="button" className="sy-button" onClick={() => select("")}><Plus size={16} aria-hidden /> New</button>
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
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
          <section className="sy-card min-w-0" aria-label="Flow canvas">
            <div className="mb-4 flex flex-wrap items-center gap-2">
              <WorkflowIcon size={18} className="text-violet" aria-hidden />
              <h2 className="mr-auto font-semibold">Flow canvas</h2>
              <span className="sy-muted">{total} of 24 steps</span>
            </div>
            {editing ? (
              <div className="space-y-3">
                <label className="sy-label">Workflow name
                  <input className="sy-field" maxLength={80} value={editor.name} onChange={e => edit({ name: e.target.value })} />
                </label>
                {active && <p className="sy-muted">For privacy, enter destinations, messages and prompts again when editing.</p>}
                <TriggerEditor trigger={editor.trigger} change={trigger => edit({ trigger })} />
              </div>
            ) : (
              <div className="space-y-2">
                <p className="break-words"><strong>{active.name}</strong> · {active.paused ? "Paused" : "Active"}</p>
                {active.trigger.type === "cron" ? (
                  <p className="sy-muted">Schedule · {active.trigger.expression} UTC
                    {active.nextRun && <> · Next run <time dateTime={active.nextRun}>{new Date(active.nextRun).toLocaleString()}</time></>}
                  </p>
                ) : (
                  <WebhookSetup key={active.id} workflow={active} scope={library!.scope}
                    rotate={webhookSecret => save(`/${id}/rotate`, "Signing key replaced.", { webhookSecret })} />
                )}
              </div>
            )}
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
          </section>
          <div className="min-w-0 space-y-4">
            <section className="sy-card space-y-3" aria-label="Dry-run simulator">
              <h2 className="flex items-center gap-2 font-semibold"><FlaskConical size={18} aria-hidden /> Simulator</h2>
              <p className="sy-muted">A dry run traces each step without contacting services. Use sample data without secrets.</p>
              <label className="sy-label">Input data (JSON)
                <textarea className="sy-field font-mono" rows={3} spellCheck={false} autoComplete="off" value={payload}
                  onChange={e => { setPayload(e.target.value); setResult(undefined); setNotice(""); }} />
              </label>
              <div className="flex flex-wrap gap-2">
                <button type="button" className="sy-button" onClick={() => run(true)}>Dry run</button>
                {!editing && <button type="button" className="sy-button" disabled={active.paused} onClick={() => run(false)}>
                  <Play size={16} aria-hidden /> Run live
                </button>}
              </div>
              {result && (
                <div>
                  <h3 className="font-medium">{result.dryRun ? "Dry run" : "Live run"} · {result.status} · {result.durationMs} ms</h3>
                  <RunTrace run={result} />
                </div>
              )}
            </section>
            {active && <RunHistory key={id} workflowId={id} refresh={result?.id} onAccessLost={onAccessLost} />}
          </div>
        </div>
      </fieldset>
    </div>
  );
}
