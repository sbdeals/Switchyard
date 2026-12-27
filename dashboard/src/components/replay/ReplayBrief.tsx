"use client";

import { useRef, useState } from "react";
import { Copy } from "lucide-react";
import { investigationBrief, serviceAlias, type BriefInput } from "@/lib/replay/brief";

export function ReplayBrief({ onInspect, ...props }: BriefInput & { onInspect?: () => void }) {
  const preview = useRef<HTMLTextAreaElement>(null);
  const [result, setResult] = useState<{ text: string; message: string }>();
  const text = investigationBrief(props);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setResult({ text, message: "Copied" });
    } catch {
      if (preview.current?.value === text) preview.current.select();
      setResult({ text, message: "Clipboard unavailable. Copy the selected text manually." });
    }
  }

  return (
    <details onToggle={(event) => { if (event.currentTarget.open) onInspect?.(); }}
      className="rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] text-sm">
      <summary className="cursor-pointer px-4 py-3 font-medium">Investigation brief</summary>
      <div className="space-y-3 px-4 pb-4 text-xs text-[var(--color-fg-muted)]">
        <p>Share this interval with a teammate or AI assistant. Review the timing, metrics and connections before sharing.</p>
        <textarea ref={preview} aria-label="Brief with service aliases" readOnly value={text} rows={10}
          className="block w-full rounded-lg border border-[var(--color-border-control)] bg-[var(--color-code-bg)] p-3 font-mono leading-relaxed text-[var(--color-fg)]" />
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" onClick={copy}
            className="inline-flex items-center gap-2 rounded-lg bg-[var(--color-brand-strong)] px-3 py-2 font-medium text-white hover:bg-[var(--color-brand-deep)]">
            <Copy aria-hidden className="size-3.5" /> Copy brief
          </button>
          <span role="status">{result?.text === text && result.message}</span>
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          <span>Local key · excluded from copy</span>
          {props.graph.nodes.map((node, i) => (
            <span key={node.id} className="wrap-anywhere"><b className="font-mono text-[var(--color-violet)]">{serviceAlias(i)}</b> {node.name}</span>
          ))}
        </div>
      </div>
    </details>
  );
}
