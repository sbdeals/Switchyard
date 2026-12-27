"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, X } from "lucide-react";
import { modelInstructions, toolInstructions } from "@/lib/agent-runtime/model-instructions";
import { normalizeAgentName, toolPermission, type AgentAccess, type AgentSettings, type ToolRules } from "@/lib/agent-runtime/preferences-types";
import { toolCatalog } from "@/lib/agent-runtime/tools/catalog";
import { ToolExceptions, ToolPermissions } from "./ToolPermissions";

const choices = [
  ["read", "Read only", "Allow reads and block changes."],
  ["ask", "Ask first", "Allow reads and ask before each change."],
  ["full", "Full access", `Allow all ${toolCatalog.length} tools, including shell commands, without asking.`],
] as const;

function accessWarning(settings: AgentSettings) {
  if (toolPermission(settings, "run_in_app") === "allow") {
    if (settings.access === "full" && !Object.keys(settings.toolRules ?? {}).length) {
      return "Shell commands can read secrets. The agent can also delete apps and unlock connected doors.";
    }
    return "Shell commands can read secrets and change data inside your apps without approval.";
  }
  const changes = toolCatalog.filter(tool => tool.risk !== "look");
  if (changes.some(tool => toolPermission(settings, tool.name) === "allow")) {
    return "Changes marked Allow run without approval.";
  }
  if (settings.access === "read" && changes.some(tool => toolPermission(settings, tool.name) === "ask")) {
    return "Your exceptions let the agent make changes with your approval.";
  }
}

export function AgentSettingsDialog({ settings, save, error, close, projectName }: {
  settings: AgentSettings;
  save: (name: string, access: AgentAccess, rules: ToolRules) => Promise<boolean>;
  error: string;
  close: () => void;
  projectName: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const warning = useRef<HTMLParagraphElement>(null);
  const customize = useRef<HTMLButtonElement>(null);
  const [name, setName] = useState(settings.name);
  const [access, setAccess] = useState(settings.access);
  const [rules, setRules] = useState<ToolRules>(settings.toolRules ?? {});
  const [panel, setPanel] = useState<"tools" | "review">();
  const [busy, setBusy] = useState(false);
  const normalized = normalizeAgentName(name);
  const custom = Object.keys(rules).length > 0;
  const hadFull = settings.access === "full" && !Object.keys(settings.toolRules ?? {}).length;
  const grantFull = access === "full" && !custom && !hadFull;
  const notice = accessWarning({ ...settings, access, toolRules: rules });
  // Close while the dialog is still attached so the browser restores focus.
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const opener = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      // A save disables the opener until the parent finishes this render.
      requestAnimationFrame(() => {
        if (document.activeElement === document.body && opener instanceof HTMLElement && opener.isConnected) {
          opener.focus({ preventScroll: true });
        }
      });
    };
  }, []);
  useEffect(() => {
    if (panel === "review") customize.current?.focus();
  }, [panel]);
  useEffect(() => {
    if (grantFull || panel === "review") warning.current?.scrollIntoView({ block: "nearest" });
  }, [grantFull, panel]);
  return <dialog ref={ref} aria-labelledby="agent-settings-title"
    className="sy-enter m-auto max-h-[94dvh] w-[min(94vw,30rem)] overflow-hidden rounded-2xl border border-border-strong bg-bg-elevated text-sm text-fg shadow-2xl backdrop:bg-black/60"
    onCancel={event => {
      event.preventDefault();
      if (panel === "tools") setPanel("review");
      else if (!busy) close();
    }}>
    {panel === "tools" ? <ToolPermissions access={access} rules={rules} change={setRules} back={() => setPanel("review")} />
    : <form className="flex max-h-[92dvh] flex-col" aria-busy={busy} onSubmit={async event => {
      event.preventDefault();
      if (!normalized || busy) return;
      setBusy(true);
      try {
        if (await save(normalized, access, rules)) close();
      } finally {
        setBusy(false);
      }
    }}>
      <div className="flex items-center justify-between gap-3 px-4 pb-3 pt-4 sm:px-6 sm:pt-5">
        <h2 id="agent-settings-title" className="text-lg font-semibold">Agent settings</h2>
        <button type="button" className="rounded-lg p-2 text-fg-muted hover:bg-surface-hover" aria-label="Close settings" disabled={busy} onClick={close}>
          <X size={18} aria-hidden />
        </button>
      </div>
      <div className="min-h-0 overflow-y-auto overscroll-contain px-4 pb-2 sm:px-6">
        <div className="flex items-baseline gap-2">
          <label htmlFor="agent-name" className="font-medium">Agent name</label>
          <span id="agent-name-scope" className="text-xs text-fg-muted">All projects</span>
        </div>
        <input id="agent-name" className="mt-2 w-full rounded-lg border border-border-control bg-bg px-3 py-2.5 text-base"
          value={name} dir="auto" disabled={busy} onChange={event => setName(event.target.value)} autoComplete="off"
          aria-invalid={!normalized} aria-describedby={normalized ? "agent-name-scope" : "agent-name-hint"} />
        {!normalized && <p id="agent-name-hint" className="mt-1.5 text-xs text-warn">Use 1 to 24 visible characters.</p>}
        <fieldset className="mt-4 min-w-0 sm:mt-5" disabled={busy}>
          <legend className="max-w-full font-medium wrap-anywhere">{custom ? "Custom access" : "Access"} in <bdi>{projectName}</bdi></legend>
          <p className="mb-3 mt-1 text-xs text-fg-muted">For your local and subscription models.</p>
          {settings.reviewFullAccess && access === "ask" && !custom && <p role="status" className="mb-3 text-[13px] text-warn">
            Full access used to cover four actions. We switched you to Ask first. Select Full access again to allow every tool.
          </p>}
          {custom && <p className="mb-2 text-[13px] text-fg-muted">Changing presets clears your tool exceptions.</p>}
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border-strong">
            {choices.map(([id, title, description]) => (settings.canEdit || id === "read") &&
              <label key={id} className={"flex cursor-pointer items-start gap-3 px-3.5 py-2.5 sm:py-3 " + (access === id ? "bg-brand-soft" : "hover:bg-surface")}>
                <input type="radio" name="access" className="mt-0.5 size-4 shrink-0 accent-brand-strong" value={id}
                  checked={access === id} onChange={() => { setAccess(id); setRules({}); }} />
                <span><span className="block font-medium">{title}</span>
                  <span className="mt-0.5 block text-[13px] text-fg-muted">{settings.canEdit ? description : "Your project role allows viewing only."}</span>
                </span>
              </label>)}
          </div>
          {settings.canEdit && <>
            <button ref={customize} type="button" className="mt-1 flex min-h-10 items-center gap-1 text-[13px] font-medium text-brand hover:underline"
              onClick={() => setPanel("tools")}>Customize tools <ChevronRight size={15} aria-hidden /></button>
            <ToolExceptions rules={rules} reset={() => setRules({})} />
          </>}
        </fieldset>
        {notice && <p ref={warning} role="status" className="mt-2 scroll-mb-2 text-[13px] leading-5 text-warn">
          {notice} Your project permissions still apply.
        </p>}
        <details className="mt-3 text-[13px] text-fg-muted">
          <summary className="cursor-pointer font-medium hover:text-fg">What the model receives</summary>
          <p className="mt-2">Your chosen model can receive your redacted question, project details, session summaries, tool names and redacted results. Results may include logs, shared files or documents. Keep secrets out of messages.</p>
          <p className="mt-2">Delegating a coding task can send the job and files from the selected shared folder to the coding provider.</p>
          <p className="mt-2">Switchyard runs tools under your permissions. Subscription clients run in isolation. Gemini uses a temporary tool policy that Switchyard removes after each turn.</p>
          <h3 className="mt-3 font-medium text-fg">Switchyard’s chat instructions</h3>
          <blockquote className="mt-1 border-l-2 border-border-strong pl-3">{modelInstructions}</blockquote>
          <details className="mt-3">
            <summary className="cursor-pointer font-medium hover:text-fg">Additional instructions when tools are enabled</summary>
            <blockquote className="mt-2 border-l-2 border-border-strong pl-3 whitespace-pre-wrap wrap-anywhere">{toolInstructions}</blockquote>
          </details>
        </details>
      </div>
      {error && <p role="alert" className="px-4 pt-2 text-sm text-danger sm:px-6">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2 px-4 py-3 sm:px-6 sm:py-4">
        <button type="button" className="sy-button" disabled={busy} onClick={close}>Cancel</button>
        <button type="submit" className="sy-primary" disabled={!normalized || busy}>
          {busy ? "Saving…" : grantFull ? "Allow full access" : "Save changes"}
        </button>
      </div>
    </form>}
  </dialog>;
}
