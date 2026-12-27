import { useState, type ChangeEvent } from "react";
import { ArrowLeft, ChevronRight, Search, SquareTerminal, X } from "lucide-react";
import { toolPermission, type AgentSettings } from "@/lib/agent-runtime/preferences-types";
import { getTool, toolCatalog, type ToolName, type ToolProperty } from "@/lib/agent-runtime/tools/catalog";
import type { TurnRequest } from "@/lib/agent-runtime/types";
import type { UnifiedContextSnapshot } from "@/lib/context-graph/types";
import { targetService } from "./agent-composer-actions";
import { directToolRequest, toolTargets, type FormValues } from "./agent-tool-form";

interface Scope {
  graph: UnifiedContextSnapshot;
  environmentLabel: (id: string) => string;
  projectName: string;
}

interface Props extends Scope {
  id: string;
  settings: AgentSettings;
  disabled: boolean;
  close: () => void;
  send: (request: TurnRequest) => void;
}

const groups = [...new Set(toolCatalog.map(tool => tool.group))];
const icon = "grid size-9 shrink-0 place-items-center rounded-lg text-fg-muted hover:bg-surface-hover hover:text-fg";
const fieldStyle = "sy-field text-base sm:text-sm";
const modes = { allow: "Run", ask: "Ask first", deny: "Off" };

export function AgentToolPicker({ id, disabled, close, ...props }: Props) {
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState("");
  const [name, select] = useState<ToolName>();
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = toolCatalog.filter(tool => (!group || group === tool.group) &&
    terms.every(term => [tool.name, tool.title, tool.description, tool.group].some(text => text.toLowerCase().includes(term))));

  return (
    <fieldset id={id} aria-label="Choose a tool" disabled={disabled}
      className="min-w-0 overflow-hidden rounded-2xl border border-border-strong bg-surface text-sm wrap-anywhere">
      <div className="flex max-h-[min(58dvh,calc(100cqh-14rem))] min-w-0 flex-col sm:max-h-[min(48dvh,calc(100cqh-17rem))]">
        <div className="flex min-w-0 shrink-0 items-center gap-1.5 border-b border-border p-2">
          {name ? (
            <>
              <button type="button" autoFocus className={icon} aria-label="Back to tools" onClick={() => select(undefined)}>
                <ArrowLeft aria-hidden className="size-4" />
              </button>
              <h3 className="min-w-0 flex-1 font-semibold">{getTool(name).title}</h3>
            </>
          ) : (
            <>
              <div className="relative min-w-0 flex-1">
                <Search aria-hidden className="pointer-events-none absolute top-3 left-2.5 size-4 text-fg-muted" />
                <input type="search" aria-label="Search tools" placeholder="Search" autoComplete="off" autoFocus
                  className={fieldStyle + " pr-1 pl-8"} value={query} onChange={event => setQuery(event.target.value)} />
              </div>
              <select className={fieldStyle + " w-[36%] max-w-40 px-1.5"} aria-label="Tool group"
                value={group} onChange={event => setGroup(event.target.value)}>
                <option value="">All ({toolCatalog.length})</option>
                {groups.map(label => <option key={label}>{label}</option>)}
              </select>
            </>
          )}
          <button type="button" onClick={close} aria-label="Close tools" className={icon}><X aria-hidden className="size-4" /></button>
        </div>
        {name ? <ToolEditor key={name} name={name} {...props} /> : (
          <div key={group + query} className="min-h-0 overflow-y-auto overscroll-contain p-1">
            {matches.length === 0 && <p role="status" className="p-3 text-fg-muted">No tools match this search.</p>}
            {matches.map(tool => {
              const mode = toolPermission(props.settings, tool.name);
              return (
                <button key={tool.name} type="button" aria-label={tool.title} aria-describedby={id + tool.name}
                  title={tool.description} disabled={mode === "deny"} onClick={() => mode !== "deny" && select(tool.name)}
                  className="flex min-h-10 w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left enabled:hover:bg-surface-hover disabled:opacity-60">
                  {tool.name === "run_in_app" && <SquareTerminal aria-hidden className="size-4 shrink-0" />}
                  <span className="min-w-0 flex-1">{tool.title}</span>
                  <span className="hidden text-xs text-fg-muted sm:inline">{tool.group}</span>
                  <span id={id + tool.name} className={"shrink-0 text-right text-xs sm:w-16 " +
                    (mode === "allow" && tool.risk !== "look" ? "text-warn" : "text-fg-muted")}>
                    {tool.name === "ask_for_secret" && mode !== "deny" ? "Private" : modes[mode]}
                  </span>
                  <ChevronRight aria-hidden className="size-3.5 shrink-0 text-fg-muted" />
                </button>
              );
            })}
          </div>
        )}
      </div>
    </fieldset>
  );
}

function ToolEditor({ name, settings, send, ...scope }: Omit<Props, "id" | "disabled" | "close"> & { name: ToolName }) {
  const [values, setValues] = useState<FormValues>({});
  const { graph, projectName, environmentLabel } = scope;
  const { description, input, risk } = getTool(name);
  const { request, problem } = directToolRequest(graph, settings, name, values);
  const app = targetService(graph, values.app);
  const environment = app?.environmentId ?? graph.scope.environmentId;
  const review = toolPermission(settings, name) === "ask" || name === "ask_for_secret";
  const immediate = !review && risk !== "look";
  const action = name === "run_in_app" ? "command" : "tool";
  return (
    <div className="min-h-0 space-y-3 overflow-y-auto overscroll-contain p-3">
      <div>
        <p className="text-[13px] leading-5">{description}</p>
        <p className="mt-1 text-xs text-fg-muted">
          <bdi>{projectName}</bdi> / <bdi>{environment ? environmentLabel(environment) : "All environments"}</bdi>
          {app && <> / <bdi>{app.name}</bdi> (<bdi>{app.serviceId}</bdi>)</>}
        </p>
      </div>
      <div className="grid min-w-0 gap-2 sm:grid-cols-2">
        {Object.entries(input.properties).map(([field, property]) => {
          const required = !!input.required?.includes(field);
          // Optional project references always default to the active scope.
          if (!required && field === "project") return null;
          return <ToolField key={field} {...scope} name={name} field={field} property={property}
            required={required} values={values} update={value => setValues({
              ...values, ...(field === "app" ? { database: "" } : {}), [field]: value,
            })} />;
        })}
      </div>
      {problem && <p role="status" className="text-xs text-warn">{problem}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={!request} onClick={() => request && send(request)}
          className={immediate ? "sy-button border-warn bg-warn-soft text-warn" : "sy-primary"}>
          {name === "ask_for_secret" ? "Continue privately" : (review ? "Review " : "Run ") + action}
        </button>
        {immediate && <strong className="text-xs font-medium text-warn">Runs immediately.</strong>}
      </div>
    </div>
  );
}

function ToolField({ name, field, required, property, values, update, graph, projectName, environmentLabel }: Scope & {
  name: ToolName; field: string; required: boolean; property: ToolProperty; values: FormValues; update: (value: string) => void;
}) {
  const label = field === "command" ? "Shell command" : field === "html" ? "HTML" :
    field === "id" ? "ID" : field[0].toUpperCase() + field.slice(1).replaceAll("_", " ");
  const { type, description } = property;
  const control = {
    "aria-label": label, "aria-description": description, title: description, required, value: values[field] ?? "",
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => update(event.target.value),
  };
  const target = field === "app" || field === "database";
  const multiline = type === "object" || type === "array" || (property.maxLength ?? 0) > 1_000;
  const numeric = type === "integer" || type === "number" || field === "code";

  function editor() {
    if (target) {
      const options = toolTargets(graph, name, field, values.app);
      const empty = name === "run_in_app" ? "No running local apps" :
        field === "database" && !values.app ? "Choose an app first" : "No matching services";
      return (
        <select {...control} className={fieldStyle} disabled={!options.length}>
          <option value="">{options.length ? required ? "Choose " + field : "All apps" : empty}</option>
          {options.map(item => <option value={item.serviceId} key={item.serviceId}>
            {item.name} · {environmentLabel(item.environmentId)} · {item.serviceId}
          </option>)}
        </select>
      );
    }
    if (field === "project" || property.enum || type === "boolean") {
      return (
        <select {...control} className={fieldStyle}>
          <option value="">{required ? "Choose…" : "Default"}</option>
          {field === "project" && <option value={graph.scope.projectId}>{projectName} · {graph.scope.projectId}</option>}
          {property.enum?.map(value => <option key={value}>{value}</option>)}
          {type === "boolean" && <><option value="true">Yes</option><option value="false">No</option></>}
        </select>
      );
    }
    if (multiline) {
      const hint = type === "object" ? '{"name":"value"}' : type === "array" ? "One per line" : description;
      return <textarea {...control} dir="ltr" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
        rows={3} placeholder={hint} className={fieldStyle + " max-h-[32dvh] min-h-20 resize-y font-mono [field-sizing:content]"} />;
    }
    return <input {...control} className={fieldStyle} autoComplete="off" autoCapitalize="none" spellCheck={false}
      type={field === "code" ? "password" : "text"} inputMode={numeric ? type === "number" ? "decimal" : "numeric" : "text"}
      placeholder={description} />;
  }

  return (
    <label className={"grid min-w-0 content-start gap-1 text-[13px] " + (target || multiline ? "sm:col-span-2" : "")}>
      <span className="font-medium">{label}{!required && <span className="font-normal text-fg-muted"> · Optional</span>}</span>
      {editor()}
      {(type === "object" || type === "array" || type === "boolean") && <span className="text-xs text-fg-muted">{description}</span>}
    </label>
  );
}
