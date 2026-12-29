"use client";

import { useState } from "react";
import { Link as LinkIcon } from "lucide-react";
import { useSavedFlash } from "@/agent/components/service/primitives";
import { copyText } from "@/agent/components/shell/copy";
import { forPrograms } from "@/agent/lib/own-address";

export function CopyLinkButton() {
  const [copied, flashCopied] = useSavedFlash();
  const [error, setError] = useState(false);

  async function copy() {
    try {
      await copyText(forPrograms(window.location.href));
      setError(false);
      flashCopied();
    } catch {
      setError(true);
    }
  }

  return (
    <div className="text-right">
      <button
        type="button"
        onClick={copy}
        title="Copy a link that opens this in Switchyard, for you and whoever may sign in here"
        className="inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1 text-xs text-[var(--color-fg-muted)] hover:bg-[var(--color-surface)] hover:text-[var(--color-fg)]"
      >
        <LinkIcon className="size-3.5" />
        {/* On a phone, the name of the app needs the room. */}
        <span className={copied ? undefined : "max-sm:sr-only"}>{copied ? "Copied" : "Link to this panel"}</span>
      </button>
      {error && <p role="status" className="text-xs text-[var(--color-danger)]">Copy the address from the top of your browser.</p>}
    </div>
  );
}
