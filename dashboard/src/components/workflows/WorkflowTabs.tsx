import { useEffect } from "react";
import { useSearchParams } from "next/navigation";
import { Bot, Workflow } from "lucide-react";
import { nextTabIndex } from "@/lib/tab-navigation";

const tabs = [
  { id: "builder", title: "Builder & runs", Icon: Workflow },
  { id: "agents", title: "Agents", Icon: Bot },
] as const;
type Tab = typeof tabs[number]["id"];

export function useWorkflowTab(): Tab {
  return useSearchParams()?.get("tab") === "agents" ? "agents" : "builder";
}

// Use native history so switching tabs leaves any unsaved edits intact.
export function openWorkflowTab(tab: Tab, fromCommand = false) {
  const url = new URL(window.location.href);
  if (tab === "agents") url.searchParams.set("tab", tab);
  else url.searchParams.delete("tab");
  if (!fromCommand) url.hash = "";
  if (url.href === window.location.href) return;
  if (fromCommand) window.history.replaceState(null, "", url);
  else window.history.pushState(null, "", url);
}

export function WorkflowTabs({ current }: { current: Tab }) {
  useEffect(() => {
    function jump() {
      if (location.hash === "#workflow-agents") openWorkflowTab("agents", true);
      if (["#workflow-editor", "#simulator", "#run-history"].includes(location.hash)) openWorkflowTab("builder", true);
    }
    jump();
    window.addEventListener("hashchange", jump);
    return () => window.removeEventListener("hashchange", jump);
  }, []);

  return (
    <div role="tablist" aria-label="Workflow studio" className="flex gap-2 border-b border-border-strong"
      onKeyDown={event => {
        const next = nextTabIndex(event.key, tabs.findIndex(tab => tab.id === current), tabs.length);
        if (next === null) return;
        event.preventDefault();
        event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
        openWorkflowTab(tabs[next].id);
      }}>
      {tabs.map(({ id, title, Icon }) => (
        <button type="button" role="tab" id={`tab-${id}`} key={id} aria-selected={current === id}
          aria-controls={`panel-${id}`} tabIndex={current === id ? 0 : -1}
          className="flex min-h-10 items-center gap-2 border-b-2 border-transparent px-3 font-medium text-fg-muted hover:text-fg aria-selected:border-violet aria-selected:text-fg"
          onClick={() => openWorkflowTab(id)}>
          <Icon size={16} aria-hidden />{title}
        </button>
      ))}
    </div>
  );
}
