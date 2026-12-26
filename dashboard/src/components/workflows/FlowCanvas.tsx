import { useLayoutEffect, useRef } from "react";
import { ArrowDown, ArrowUp, Bell, Bot, GitBranch, Globe, Plus, SquareCheck, X } from "lucide-react";
import { useDensity } from "@/components/platform/Density";
import type { OutputType, Step } from "@/lib/workflows/types";

const actions = {
  internal: { label: "Internal action", simple: "Copy or check a value", Icon: SquareCheck },
  http: { label: "HTTP request", simple: "Contact a web service", Icon: Globe },
  notification: { label: "Notification", simple: "Send a notification", Icon: Bell },
  ai: { label: "AI prompt", simple: "Ask AI", Icon: Bot },
  condition: { label: "Condition", simple: "Choose between two paths", Icon: GitBranch },
};

export function newStep(type: Step["type"]): Step {
  switch (type) {
    case "internal": return { type, action: "record", field: "priority" };
    case "http": return { type, method: "GET", url: "" };
    case "notification": return { type, url: "", message: "" };
    case "ai": return { type, prompt: "", schema: { summary: "string" }, localOnly: true };
    case "condition": return { type, field: "priority", equals: "high", then: [newStep("internal")], else: [] };
  }
}

export function countSteps(steps: Step[]): number {
  return steps.reduce((n, step) => n + 1 + (step.type === "condition"
    ? countSteps(step.then) + countSteps(step.else) : 0), 0);
}

function SchemaEditor({ schema, change }: {
  schema: Record<string, OutputType>;
  change: (schema: Record<string, OutputType>) => void;
}) {
  const entries = Object.entries(schema);
  const update = (i: number, field: string, type: OutputType) => {
    if (field !== entries[i][0] && Object.hasOwn(schema, field)) return;
    change(Object.fromEntries(entries.map((entry, j) => i === j ? [field, type] : entry)));
  };
  return (
    <fieldset className="space-y-2">
      <legend className="sy-label">Structured output</legend>
      {entries.map(([field, type], i) => (
        <div key={i} className="flex flex-wrap gap-2">
          <input className="sy-field min-w-24 flex-1" aria-label={`Output field ${i + 1}`} maxLength={48} value={field}
            onChange={e => update(i, e.target.value, type)} />
          <select className="sy-field min-w-24 flex-1" aria-label={`Output type ${i + 1}`} value={type}
            onChange={e => update(i, field, e.target.value as OutputType)}>
            <option value="string">Text</option><option value="number">Number</option><option value="boolean">True or false</option>
          </select>
          <button className="sy-button" type="button" aria-label={`Remove output ${i + 1}`} disabled={entries.length === 1}
            onClick={() => change(Object.fromEntries(entries.filter((_, j) => j !== i)))}><X aria-hidden size={16} /></button>
        </div>
      ))}
      <button className="sy-button" type="button" disabled={entries.length >= 12 || Object.hasOwn(schema, "")}
        onClick={() => change({ ...schema, "": "string" })}>Add output field</button>
    </fieldset>
  );
}

function StepFields({ step, change }: { step: Step; change: (step: Step) => void }) {
  const simple = useDensity().mode === "simple";
  switch (step.type) {
    case "http":
    case "notification":
      return (
        <>
          <label className="sy-label">Public destination
            <input type="url" className="sy-field" autoComplete="off" placeholder="https://example.com/receive" value={step.url}
              maxLength={2048} onChange={e => change({ ...step, url: e.target.value })} />
          </label>
          {step.type === "http" ? (
            <label className="sy-label">Request method
              <select className="sy-field" value={step.method} onChange={e => change({ ...step, method: e.target.value as "GET" | "POST" })}>
                <option>GET</option><option>POST</option>
              </select>
            </label>
          ) : (
            <label className="sy-label">Fixed message
              <input className="sy-field" maxLength={1024} autoComplete="off" value={step.message}
                onChange={e => change({ ...step, message: e.target.value })} />
            </label>
          )}
          <p className="sy-muted">Use a public HTTP or HTTPS address without credentials. The response code is available as <code>httpStatus</code>.</p>
        </>
      );
    case "ai":
      return (
        <>
          <label className="sy-label">Prompt template
            <input className="sy-field" placeholder="Summarize {{request}}" value={step.prompt} maxLength={2048} autoComplete="off"
              onChange={e => change({ ...step, prompt: e.target.value })} />
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={step.localOnly} onChange={e => change({ ...step, localOnly: e.target.checked })} />
            Require local AI only
          </label>
          <p className="sy-muted">Use {"{{field}}"} for input values. Clearing this box allows the host’s shared AI adapter to receive the prompt.</p>
          <SchemaEditor schema={step.schema} change={schema => change({ ...step, schema })} />
        </>
      );
    case "condition":
    case "internal":
      return (
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="sy-label">Input field
            <input className="sy-field" value={step.field} maxLength={48} onChange={e => change({ ...step, field: e.target.value })} />
          </label>
          {step.type === "condition" ? (
            <label className="sy-label">Equals
              <input className="sy-field" value={step.equals} maxLength={80} onChange={e => change({ ...step, equals: e.target.value })} />
            </label>
          ) : (
            <label className="sy-label">Action
              <select className="sy-field" value={step.action}
                onChange={e => change({ ...step, action: e.target.value as typeof step.action })}>
                <option value="record">{simple ? "Copy into the “recorded” field" : "Copy to recorded"}</option>
                <option value="require-field">{simple ? "Stop if empty" : "Require a value"}</option>
              </select>
            </label>
          )}
        </div>
      );
  }
}

interface FlowProps {
  steps: Step[];
  change?: (steps: Step[]) => void;
  prefix?: string;
  depth?: number;
  remaining: number;
}

/** Nested ordered lists keep both sides of a branch traversable with a keyboard. */
export function FlowCanvas({ steps, change, prefix = "", depth = 0, remaining }: FlowProps) {
  const { mode } = useDensity();
  // Reordering changes which step occupies an index. Keep focus with the
  // user's action instead of leaving it on a different step's remove button.
  const list = useRef<HTMLOListElement>(null);
  const add = useRef<HTMLSelectElement>(null);
  const focusIndex = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (focusIndex.current === null) return;
    const item = list.current?.children[focusIndex.current];
    const group = item?.querySelector<HTMLElement>('[role="group"]');
    (group ?? add.current)?.focus();
    focusIndex.current = null;
  }, [steps]);
  return (
    <div className="min-w-0">
      <ol ref={list} aria-label={prefix ? `Actions for ${prefix}` : "Workflow steps"}>
        {steps.map((step, i) => {
          const path = prefix + (i + 1);
          const { label, simple, Icon } = actions[step.type];
          const replace = (next: Step) => change?.(steps.map((s, j) => j === i ? next : s));
          const move = (delta: number) => {
            const next = steps.slice();
            next.splice(i, 1);
            next.splice(i + delta, 0, step);
            focusIndex.current = i + delta;
            change?.(next);
          };
          return (
            <li key={path} className="sy-enter min-w-0">
              <div aria-hidden className="ml-5 h-4 border-l-2 border-border-control" />
              <div role="group" aria-label={`Step ${path} · ${label}`} tabIndex={-1}
                className="space-y-3 rounded-xl border border-border-strong bg-bg-elevated p-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet sm:p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Icon size={18} aria-hidden className="text-violet" />
                  <strong className="mr-auto break-words">{path} · {mode === "simple" ? simple : label}</strong>
                  {change && (
                    <>
                      <button type="button" aria-label={`Move step ${path} up`} className="sy-button" disabled={i === 0}
                        onClick={() => move(-1)}><ArrowUp size={16} aria-hidden /></button>
                      <button type="button" aria-label={`Move step ${path} down`} className="sy-button" disabled={i + 1 === steps.length}
                        onClick={() => move(1)}><ArrowDown size={16} aria-hidden /></button>
                      <button type="button" aria-label={`Remove step ${path}`} className="sy-button"
                        onClick={() => {
                          focusIndex.current = Math.min(i, steps.length - 2);
                          change(steps.filter((_, j) => j !== i));
                        }}><X size={16} aria-hidden /></button>
                    </>
                  )}
                </div>
                {change && <StepFields step={step} change={replace} />}
                {step.type === "condition" && (["then", "else"] as const).map(branch => (
                  <div key={branch} className="border-l-2 border-border-control pl-2">
                    <span className="font-medium text-teal">{branch === "then" ? "If matched" : "Otherwise"}</span>
                    <FlowCanvas steps={step[branch]} prefix={`${path}.${branch}.`} remaining={remaining} depth={depth + 1}
                      change={change && (next => replace({ ...step, [branch]: next }))} />
                  </div>
                ))}
              </div>
            </li>
          );
        })}
      </ol>
      {change && (
        <div className="mt-3 flex items-center gap-2">
          <Plus size={16} aria-hidden />
          <select ref={add} className="sy-field" aria-label={prefix ? `Add a step in ${prefix}` : "Add a step"} value=""
            disabled={remaining <= 0} onChange={e => {
              focusIndex.current = steps.length;
              change([...steps, newStep(e.target.value as Step["type"])]);
            }}>
            <option disabled value="">{remaining <= 0 ? "24 steps reached" : "Add a step"}</option>
            {Object.entries(actions).map(([type, { label, simple }]) => (
              <option key={type} value={type} disabled={type === "condition" && (depth >= 4 || remaining < 2)}>
                {mode === "simple" ? simple : label}
              </option>
            ))}
          </select>
        </div>
      )}
    </div>
  );
}
