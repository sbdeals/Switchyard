"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, Search } from "lucide-react";
import { toolPermission, type AgentAccess, type ToolPermission, type ToolRules } from "@/lib/agent-runtime/preferences-types";
import { isToolName, toolCatalog, type ToolName } from "@/lib/agent-runtime/tools/catalog";

const groups = [...new Set(toolCatalog.map(tool => tool.group))];
const labels = { allow: "Allow", ask: "Ask", deny: "Deny" };
const link = "min-h-9 text-[13px] font-medium text-brand hover:underline";

export function ToolExceptions({ rules, reset }: { rules: ToolRules; reset: () => void }) {
  const exceptions = toolCatalog.filter(tool => rules[tool.name]);
  if (!exceptions.length) return null;
  return <div className="text-[13px]">
    <div className="flex items-center justify-between gap-2">
      <p className="font-medium">{exceptions.length} {exceptions.length === 1 ? "exception" : "exceptions"}</p>
      <button type="button" className={link} onClick={reset}>Reset all</button>
    </div>
    <ul className="max-h-24 space-y-1 overflow-y-auto" tabIndex={exceptions.length > 3 ? 0 : undefined}>
      {exceptions.map(tool => <li key={tool.name} className="flex justify-between gap-2">
        <span className="text-fg-muted">{tool.title}</span>
        <span className="font-medium">{labels[rules[tool.name]!]}</span>
      </li>)}
    </ul>
  </div>;
}

export function ToolPermissions({ access, rules, change, back }: {
  access: AgentAccess;
  rules: ToolRules;
  change: (rules: ToolRules) => void;
  back: () => void;
}) {
  const backButton = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState("");
  const [exceptionsOnly, setExceptionsOnly] = useState(false);
  const count = Object.keys(rules).length;
  const search = query.trim().toLowerCase();
  const terms = search.split(/[\s_-]+/).filter(Boolean);
  const exactName = isToolName(search);
  const filtered = terms.length > 0 || exceptionsOnly;
  const visible = toolCatalog.filter(tool => {
    if (exceptionsOnly && !rules[tool.name]) return false;
    if (exactName) return tool.name === search;
    const text = [tool.group, tool.title, tool.description, tool.name].join(" ").toLowerCase();
    return terms.every(term => text.includes(term));
  });
  const preset = { access, canEdit: true };
  useEffect(() => { backButton.current?.focus(); }, []);

  function setRule(name: ToolName, value: ToolPermission) {
    const next = { ...rules };
    if (value === toolPermission(preset, name)) delete next[name];
    else next[name] = value;
    change(next);
  }

  return <div className="flex h-[min(92dvh,40rem)] flex-col">
    <div className="px-4 pt-4 sm:px-6 sm:pt-5">
      <div className="flex items-center gap-2">
        <button ref={backButton} type="button" aria-label="Back to agent settings" onClick={back}
          className="-ml-2 rounded-lg p-2 text-fg-muted hover:bg-surface-hover">
          <ArrowLeft size={18} aria-hidden />
        </button>
        <h2 id="agent-settings-title" className="text-lg font-semibold">Tool permissions</h2>
      </div>
      <div className="relative mt-3">
        <Search aria-hidden size={16} className="absolute left-3 top-3 text-fg-muted" />
        <input type="search" value={query} onChange={event => setQuery(event.target.value)}
          aria-label="Search tools" placeholder={`Search ${toolCatalog.length} tools`}
          className="sy-field pl-9 text-base sm:text-sm" />
      </div>
      <div className="flex min-h-10 items-center justify-between gap-2 text-xs text-fg-muted">
        <span role="status">{visible.length} {visible.length === 1 ? "tool" : "tools"}</span>
        {(count > 0 || exceptionsOnly) && <button type="button"
          className={link} onClick={() => setExceptionsOnly(!exceptionsOnly)}>
          {exceptionsOnly ? "Show all tools" : `Show exceptions (${count})`}
        </button>}
      </div>
    </div>
    <div key={search + exceptionsOnly} className="mx-4 min-h-0 flex-1 overflow-y-auto overscroll-contain border-y border-border sm:mx-6">
      {!visible.length && <p className="py-5 text-center text-fg-muted">
        {exceptionsOnly && !count ? "All tools follow the preset." : "No matching tools."}
      </p>}
      {groups.map(group => {
        const tools = visible.filter(tool => tool.group === group);
        if (!tools.length) return null;
        const changed = tools.filter(tool => rules[tool.name]).length;
        return <details key={group} open={filtered} className="group border-b border-border last:border-0">
          <summary className="flex min-h-11 list-none items-center gap-2 rounded-lg px-2 font-medium hover:bg-surface">
            <ChevronRight className="shrink-0 text-fg-muted group-open:rotate-90" size={15} aria-hidden />
            {group}
            <span className="ml-auto text-xs font-normal text-fg-muted">{changed > 0 && !exceptionsOnly
              ? `${changed} of ${tools.length} changed` : tools.length}</span>
          </summary>
          {tools.map(tool => {
            const id = `permission-${tool.name}`;
            const defaultRule = toolPermission(preset, tool.name);
            return <div key={tool.name} className="border-t border-border px-2 py-3">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor={id} className="font-medium" title={tool.name}>{tool.title}</label>
                <select id={id} aria-describedby={id + "-description"} value={rules[tool.name] ?? defaultRule}
                  className={"min-h-9 w-22 shrink-0 rounded-lg border bg-surface px-2 text-sm " +
                    (rules[tool.name] ? "border-brand text-brand" : "border-border-control")}
                  onChange={event => setRule(tool.name, event.target.value as ToolPermission)}>
                  {Object.entries(labels).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
                </select>
              </div>
              <p id={id + "-description"} className="mt-1.5 text-[13px] text-fg-muted">{tool.description}</p>
              {rules[tool.name] && <button type="button" className={link}
                aria-label={`Reset ${tool.title} to ${labels[defaultRule]}`}
                onClick={() => setRule(tool.name, defaultRule)}>Reset to {labels[defaultRule]}</button>}
            </div>;
          })}
        </details>;
      })}
    </div>
    <div className="flex justify-end px-4 py-3 sm:px-6 sm:py-4">
      <button type="button" className="sy-primary" onClick={back}>Review settings</button>
    </div>
  </div>;
}
