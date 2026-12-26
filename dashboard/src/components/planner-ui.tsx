"use client";

import { useState } from "react";
import { Copy, Download } from "lucide-react";

const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand)]";
const button = `inline-flex min-h-10 items-center justify-center gap-2 rounded-lg px-3 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-60 ${focus}`;

export const primary = `${button} bg-[var(--color-brand-strong)] text-white hover:bg-[var(--color-brand-deep)]`;
export const secondary = `${button} border border-[var(--color-border-control)] bg-[var(--color-surface)] hover:bg-[var(--color-surface-hover)]`;
export const control = `min-h-10 w-full min-w-0 rounded-lg border border-[var(--color-border-control)] bg-[var(--color-bg)] px-3 py-2 text-sm text-[var(--color-fg)] ${focus}`;
export const panel = "min-w-0 rounded-[var(--radius-card)] border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] p-4 sm:p-5";
export const muted = "text-sm text-[var(--color-fg-muted)]";
export const heading = "text-base font-semibold tracking-tight";

/** Only for generated, display-safe output. Clipboard access requires a user gesture. */
export function CopyBlock({ label, text }: { label: string; text: string }) {
  const [result, setResult] = useState<{ text: string; message: string }>();
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setResult({ text, message: "Copied" });
    } catch {
      setResult({ text, message: "Select the text below and copy it manually." });
    }
  }
  return (
    <div className="min-w-0 overflow-hidden rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-code-bg)]">
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--color-border-strong)] p-2 pl-3">
        <span className="mr-auto text-sm font-medium">{label}</span>
        <span className={muted} role="status">{result?.text === text && result.message}</span>
        <button type="button" className={secondary} onClick={copy} aria-label={`Copy ${label}`}>
          <Copy aria-hidden="true" className="size-4" /> Copy
        </button>
      </div>
      <pre tabIndex={0} role="region" aria-label={label}
        className="max-h-96 overflow-auto p-3 text-xs leading-5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--color-brand)]">
        <code>{text}</code>
      </pre>
    </div>
  );
}

/** Use compact JSON so even a large fleet stays within the CLI input limit. */
export function DownloadJson({ filename, value, label = "Download JSON" }: {
  filename: string; value: unknown; label?: string;
}) {
  const [failed, setFailed] = useState(false);
  function download() {
    try {
      const url = URL.createObjectURL(new Blob([JSON.stringify(value)], { type: "application/json" }));
      try {
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        link.click();
        setFailed(false);
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch {
      setFailed(true);
    }
  }
  return (
    <>
      <button type="button" className={secondary} onClick={download}>
        <Download aria-hidden="true" className="size-4" /> {label}
      </button>
      {failed && <span role="alert">Download failed. Check browser permissions.</span>}
    </>
  );
}
