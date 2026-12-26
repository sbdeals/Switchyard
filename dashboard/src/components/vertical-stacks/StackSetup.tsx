import { useId, useRef, useState, type FormEvent } from "react";
import { Copy, Download, FileCode, LockKeyhole, ShieldCheck, X } from "lucide-react";
import { useDensity } from "@/components/platform/Density";
import { useDialogFocus } from "@/components/use-focus-trap";
import { ApiError, apiFetch } from "@/lib/api-client";
import type { StackBlueprint, StackVariable, VerticalStack } from "@/lib/vertical-stacks/types";

export function StackSetup({ stack, canConfigure, onClose }: {
  stack: VerticalStack;
  canConfigure: boolean;
  onClose: () => void;
}) {
  const titleId = useId();
  const { mode } = useDensity();
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);
  return (
    <>
      <div aria-hidden="true" className="sy-overlay fixed inset-0 z-[60] bg-black/50 backdrop-blur-sm" onClick={onClose} />
      <div ref={dialogRef} aria-labelledby={titleId} role="dialog" aria-modal="true"
        className="sy-platform sy-panel fixed inset-y-0 right-0 z-[70] flex w-full max-w-2xl flex-col border-l border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-[var(--color-border-strong)] p-5">
          <h2 id={titleId} className="text-lg font-semibold">{stack.name}</h2>
          <button type="button" data-autofocus aria-label="Close stack setup" className="sy-button shrink-0" onClick={onClose}>
            <X aria-hidden="true" className="size-4" />
          </button>
        </div>
        <div tabIndex={0} role="region" aria-label="Stack setup and configuration"
          className="min-h-0 space-y-6 overflow-y-auto overscroll-contain p-5 text-sm leading-relaxed focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-violet">
          <div className="sy-card space-y-2">
            <h3 className="flex items-center gap-2 font-semibold">
              <ShieldCheck aria-hidden="true" className="size-5 text-[var(--color-ok)]" />
              {stack.hardLocalAiOnly ? "Hard Local AI Only" : "Network and privacy"}
            </h3>
            <p>{stack.privacy.egress}</p>
            {stack.hardLocalAiOnly && (
              <p className="sy-muted">This stack stays local even if you choose a cloud model for a separate workspace connection.</p>
            )}
          </div>
          <div>
            <h3 className="mb-3 text-base font-semibold">Setup guide</h3>
            <ol className="list-decimal space-y-2 pl-5 marker:font-semibold marker:text-[var(--color-violet)]">
              {stack.guide.map((step, index) => <li key={index} className="pl-1">{step}</li>)}
            </ol>
          </div>
          <details open={mode === "pro"} className="rounded-lg border border-border-strong p-3">
            <summary className="font-medium">Included services ({stack.services.length}){mode === "pro" && " · images and ports"}</summary>
            <ul className="divide-y divide-[var(--color-border-strong)]">
              {stack.services.map((service) => (
                <li key={service.name} className="py-3">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                    <strong className="font-semibold">{service.name}</strong>
                    {service.port && <span className="sy-muted">Default private port {service.port}</span>}
                  </div>
                  <p>{service.description}</p>
                  <code className="sy-muted break-all text-xs">{service.image}</code>
                </li>
              ))}
            </ul>
          </details>
          <Settings stack={stack} canConfigure={canConfigure} />
        </div>
      </div>
    </>
  );
}

// Form fields are untrusted. Rebuild the request from approved public names.
export function publicSettings(stack: VerticalStack, form: FormData) {
  const values: Record<string, string> = Object.create(null);
  for (const variable of stack.env) {
    if (variable.secret) continue;
    const value = form.get(variable.name);
    if (typeof value === "string" && value !== "") values[variable.name] = value;
  }
  return { id: stack.id, values };
}

// Use native validation so the browser brings the first bad field back into
// view and announces its own instructions, without echoing the submitted text.
export function settingMessage(item: StackVariable, value: string) {
  if (!value) return ""; // The required attribute handles missing values.
  if (item.name === "TZ") {
    try {
      Intl.DateTimeFormat("en", { timeZone: value });
    } catch {
      return item.description;
    }
  }
  return new RegExp(item.pattern).test(value) ? "" : item.description;
}

function Settings({ stack, canConfigure }: { stack: VerticalStack; canConfigure: boolean }) {
  const prefix = useId();
  const [blueprint, setBlueprint] = useState<StackBlueprint | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function resetPreview() {
    setBlueprint(null);
    setError("");
  }

  async function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canConfigure || busy) return;
    const input = publicSettings(stack, new FormData(event.currentTarget));
    resetPreview();
    setBusy(true);
    try {
      const response = await apiFetch("/api/vertical-stacks", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), redirect: "error",
      });
      const result: StackBlueprint = await response.json();
      setBlueprint(result);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 400) setError("Check the public settings against the examples and try again.");
      else if (cause instanceof ApiError && cause.status === 401) setError("Sign in again to preview this stack.");
      else if (cause instanceof ApiError && cause.status === 403) setError("Only owners and admins can preview Compose files.");
      else setError("We could not generate the preview. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <h3 className="text-base font-semibold">Environment settings</h3>
      <p>Only enter public settings here. Add secrets to your project’s private environment before starting the stack.</p>
      <form onSubmit={preview} onChange={resetPreview} autoComplete="off" className="space-y-4">
        {stack.env.map((item) => {
          const id = prefix + item.name;
          const editable = !item.secret && canConfigure;
          return (
            <div key={item.name} className="sy-card space-y-2">
              <div className="flex flex-wrap justify-between gap-1">
                {editable ? <label className="sy-label" htmlFor={id}>{item.label}</label> : <strong>{item.label}</strong>}
                <span className="sy-muted inline-flex items-center gap-1 text-xs">
                  {item.secret && <><LockKeyhole aria-hidden="true" className="size-3.5" />Secret · </>}
                  {item.required ? "Required" : "Optional"}
                </span>
              </div>
              <code className="block break-all text-xs">{item.name}</code>
              {editable && (
                <input id={id} name={item.name} defaultValue={item.default} readOnly={busy} required={item.required}
                  onChange={({ currentTarget }) => currentTarget.setCustomValidity(settingMessage(item, currentTarget.value))}
                  className="sy-field w-full" maxLength={128} spellCheck={false} aria-describedby={id + "-hint"} />
              )}
              {!item.secret && !canConfigure && item.default && <p>Default value <code>{item.default}</code></p>}
              <p id={id + "-hint"} className="sy-muted">{item.description}</p>
            </div>
          );
        })}
        {canConfigure ? (
          <button type="submit" className="sy-primary" aria-disabled={busy}>
            <FileCode aria-hidden="true" className="size-4" />Preview Compose file
          </button>
        ) : <p className="sy-muted">Ask an owner or admin to generate the Compose file.</p>}
      </form>
      {error && <p role="alert" className="text-[var(--color-danger)]">{error}</p>}
      <p role="status">{busy ? "Building preview…" : blueprint ? "Preview ready. No services have started." : ""}</p>
      {blueprint && (
        <>
          <Preview file="compose.yaml" content={blueprint.compose} />
          {blueprint.workflow && <Preview file="workflow.json" content={blueprint.workflow} />}
        </>
      )}
    </div>
  );
}

export function Preview({ file, content }: { file: "compose.yaml" | "workflow.json"; content: string }) {
  const title = file === "compose.yaml" ? "Compose file" : "n8n workflow JSON";
  const [notice, setNotice] = useState("");
  const preview = useRef<HTMLTextAreaElement>(null);
  function download() {
    const type = file === "compose.yaml" ? "application/yaml" : "application/json";
    const url = URL.createObjectURL(new Blob([content], { type }));
    const link = document.createElement("a");
    link.href = url;
    link.download = file;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(content);
      setNotice(title + " copied.");
    } catch {
      preview.current?.focus();
      preview.current?.select();
      setNotice("Clipboard unavailable. Use your device’s Copy command on the selected text.");
    }
  }
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="mr-auto font-semibold">{title}</h4>
        <button type="button" className="sy-button" onClick={copy}>
          <Copy className="size-4" aria-hidden="true" />Copy<span className="sr-only"> {title}</span>
        </button>
        <button type="button" className="sy-button" onClick={download}>
          <Download className="size-4" aria-hidden="true" />Download {file}
        </button>
      </div>
      <p role="status" className="sy-muted">{notice}</p>
      <textarea ref={preview} tabIndex={0} readOnly wrap="off" spellCheck={false} translate="no"
        aria-label={title + " preview"} rows={14} value={content}
        className="w-full resize-y overflow-auto rounded-lg border border-[var(--color-border-control)] bg-[var(--color-code-bg)] p-4 font-mono text-xs leading-relaxed" />
    </div>
  );
}
