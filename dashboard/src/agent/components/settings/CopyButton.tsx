"use client";

import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { copyText } from "@/agent/components/shell/copy";

/** With `children` a button with words, otherwise only the picture. `label` says what is copied. */
export function CopyButton({ text, label, className, children }: { text: string; label: string; className: string; children?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2_500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <button type="button" aria-label={copied ? "Copied" : label} onClick={() => void copyText(text).then(() => setCopied(true), () => {})} className={className}>
      {copied ? <Check aria-hidden="true" className="size-4 text-[var(--color-ok)]" /> : <Copy aria-hidden="true" className="size-4" />}
      {children && (copied ? "Copied" : children)}
    </button>
  );
}
