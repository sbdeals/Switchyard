"use client";

import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { modelInstructions } from "@/lib/agent-runtime/model-instructions";
import { normalizeAgentName, type AgentAccess, type AgentSettings } from "@/lib/agent-runtime/preferences-types";

const choices = [
  ["read", "Read only", "Inspect services and answer questions."],
  ["ask", "Ask first", "Review each change before it runs."],
  ["full", "Full access", "Run changes you select without another approval."],
] as const;

export function AgentSettingsDialog({ settings, save, error, close, projectName }: {
  settings: AgentSettings;
  save: (name: string, access: AgentAccess) => Promise<boolean>;
  error: string;
  close: () => void;
  projectName: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const warning = useRef<HTMLParagraphElement>(null);
  const [name, setName] = useState(settings.name);
  const [access, setAccess] = useState(settings.access);
  const [busy, setBusy] = useState(false);
  const normalized = normalizeAgentName(name);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useEffect(() => {
    if (access === "full" && settings.access !== "full") {
      warning.current?.scrollIntoView({ block: "nearest" });
    }
  }, [access, settings.access]);
  return <dialog ref={ref} aria-labelledby="agent-settings-title"
    className="sy-enter m-auto max-h-[94dvh] w-[min(94vw,30rem)] rounded-2xl border border-border-strong bg-bg-elevated p-5 text-sm text-fg shadow-2xl backdrop:bg-black/60 sm:p-6"
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <div className="mb-3 flex sm:mb-5 items-center justify-between gap-3">
      <h2 id="agent-settings-title" className="text-lg font-semibold">Agent settings</h2>
      <button type="button" className="rounded-lg p-2 text-fg-muted hover:bg-surface-hover" aria-label="Close settings" disabled={busy} onClick={close}>
        <X size={18} aria-hidden />
      </button>
    </div>
    <form aria-busy={busy} onSubmit={async event => {
      event.preventDefault();
      if (!normalized || busy) return;
      setBusy(true);
      try {
        if (await save(normalized, access)) close();
      } finally {
        setBusy(false);
      }
    }}>
      <label htmlFor="agent-name" className="block font-medium">Agent name</label>
      <input id="agent-name" className="mt-2 w-full rounded-lg border border-border-control bg-bg px-3 py-2.5 text-base"
        value={name} dir="auto" disabled={busy} onChange={event => setName(event.target.value)} autoComplete="off"
        aria-invalid={!normalized} aria-describedby="agent-name-hint" />
      <p id="agent-name-hint" className={"mt-1.5 text-xs " + (normalized ? "text-fg-muted" : "text-warn")}>
        {normalized ? "Your name for this agent across projects." : "Use 1 to 24 visible characters."}
      </p>
      <fieldset className="mt-4 min-w-0 sm:mt-6" disabled={busy}>
        <legend className="max-w-full font-medium wrap-anywhere">Access in <bdi>{projectName}</bdi></legend>
        <p className="mb-3 mt-1 text-xs text-fg-muted">Applies equally to local and subscription models.</p>
        <div className="divide-y divide-border overflow-hidden rounded-xl border border-border-strong">
          {choices.map(([id, title, description]) => (settings.canEdit || id === "read") &&
            <label key={id} className={"flex cursor-pointer items-start gap-3 px-3.5 py-2.5 sm:py-3 " + (access === id ? "bg-brand-soft" : "hover:bg-surface")}>
              <input type="radio" name="access" className="mt-0.5 size-4 shrink-0 accent-brand-strong" value={id}
                checked={access === id} onChange={() => setAccess(id)} />
              <span><span className="block font-medium">{title}</span>
                <span className="mt-0.5 block text-[13px] text-fg-muted">{settings.canEdit ? description : "Your project role allows viewing only."}</span>
              </span>
            </label>)}
        </div>
      </fieldset>
      {access === "full" && <p ref={warning} role="status" className="mt-3 scroll-mb-28 text-[13px] leading-5 text-warn">
        You can restart or deploy services, link shared variables and create stopped apps from templates. Your project permissions still apply.
      </p>}
      <details className="mt-4 text-[13px] text-fg-muted">
        <summary className="cursor-pointer font-medium hover:text-fg">What the model receives</summary>
        <p className="mt-2">Your redacted question, service names, status, relationships, variable names, error counts and recent findings go to the model you choose. Keep secrets out of messages.</p>
        <p className="mt-2">Switchyard runs project actions. The model has no shell. Subscription clients run in isolation. Gemini uses a temporary tool policy that Switchyard removes after each turn.</p>
        <h3 className="mt-3 font-medium text-fg">Switchyard’s chat instructions</h3>
        <blockquote className="mt-1 border-l-2 border-border-strong pl-3">{modelInstructions}</blockquote>
      </details>
      {error && <p role="alert" className="mt-3 text-sm text-danger">{error}</p>}
      <div className="mt-4 flex flex-wrap justify-end gap-2 sm:mt-6">
        <button type="button" className="sy-button" disabled={busy} onClick={close}>Cancel</button>
        <button type="submit" className="sy-primary" disabled={!normalized || busy}>
          {busy ? "Saving…" : access === "full" && settings.access !== "full" ? "Allow full access" : "Save changes"}
        </button>
      </div>
    </form>
  </dialog>;
}
