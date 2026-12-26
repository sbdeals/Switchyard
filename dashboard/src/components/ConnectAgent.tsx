"use client";

import { useId, useRef, useState } from "react";
import { motion } from "framer-motion";
import { Bot, Check, Copy, Plug, ShieldAlert, X } from "lucide-react";
import { useDialogFocus } from "@/components/use-focus-trap";
import { useSavedFlash } from "@/components/service/primitives";
import { nextTabIndex } from "@/lib/tab-navigation";
import { cn } from "@/lib/utils";
import { glide } from "@/lib/motion";

// Only public commands belong here. The local CLI loads credentials at runtime.
const jsonConfig = `{
  "mcpServers": {
    "switchyard": {
      "command": "switchyard",
      "args": ["mcp", "serve"]
    }
  }
}`;

const clients = [
  {
    id: "codex",
    name: "Codex",
    cli: { label: "OpenAI Codex CLI", text: "codex mcp add switchyard -- switchyard mcp serve" },
    path: "~/.codex/config.toml",
    config: `[mcp_servers.switchyard]
command = "switchyard"
args = ["mcp", "serve"]`,
  },
  {
    id: "claude",
    name: "Claude Code",
    cli: { label: "Claude Code CLI", text: "claude mcp add --scope user switchyard -- switchyard mcp serve" },
    path: ".mcp.json (project)",
    config: jsonConfig,
  },
  {
    id: "cursor",
    name: "Cursor",
    path: "~/.cursor/mcp.json",
    config: jsonConfig,
  },
];

export function ConnectAgent({ launch = 0, simple = false }: { launch?: number; simple?: boolean }) {
  const [manual, setManual] = useState(false);
  const [dismissed, setDismissed] = useState(0);
  const open = manual || (launch > 0 && launch !== dismissed);
  const id = useId();

  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setManual(true)}
        title="Set up an MCP client"
        hidden={simple}
        className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-border-strong px-3 py-2 text-xs font-medium text-fg-muted hover:bg-surface hover:text-fg max-lg:min-h-10"
      >
        <Plug aria-hidden="true" className="size-3.5" /> Connect AI agent
      </button>
      {open && <ConnectDialog id={id} onClose={() => {
        setManual(false);
        setDismissed(launch);
      }} />}
    </>
  );
}

function ConnectDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const ref = useDialogFocus<HTMLDivElement>(onClose);
  const [selected, setSelected] = useState(0);
  const client = clients[selected];

  return (
    <div className="fixed inset-0 z-[75] flex items-center justify-center p-4">
      <div className="sy-overlay absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} />
      <div
        ref={ref}
        id={id}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-access`}
        className="sy-enter relative flex max-h-[90dvh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] shadow-2xl max-lg:[&_button]:min-h-10"
      >
        <div className="flex items-center justify-between gap-3 px-4 pt-4 sm:px-5">
          <h2 id={`${id}-title`} className="flex items-center gap-2 text-base font-semibold">
            <Bot aria-hidden="true" className="size-5 text-[var(--color-brand)]" /> Connect AI agent
          </h2>
          <button type="button" onClick={onClose} aria-label="Close agent setup" className="rounded-lg p-2 text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)] max-lg:min-w-10">
            <X aria-hidden="true" className="mx-auto size-4" />
          </button>
        </div>
        <div
          role="tablist"
          aria-label="MCP client"
          onKeyDown={(event) => {
            const next = nextTabIndex(event.key, selected, clients.length);
            if (next === null) return;
            event.preventDefault();
            setSelected(next);
            event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
          }}
          className="mx-4 mt-3 flex rounded-lg border border-[var(--color-border-strong)] p-0.5 sm:mx-5"
        >
          {clients.map(({ id: key, name }, index) => (
            <button
              key={key}
              type="button"
              role="tab"
              id={`${id}-${key}`}
              data-autofocus={index === selected || undefined}
              aria-controls={`${id}-panel`}
              aria-selected={index === selected}
              tabIndex={index === selected ? 0 : -1}
              onClick={() => setSelected(index)}
              className={cn(
                "relative flex-1 rounded-md px-1 py-2 text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand)]",
                index === selected
                  ? "text-white"
                  : "text-[var(--color-fg-muted)] hover:text-[var(--color-fg)]"
              )}
            >
              {index === selected && (
                <motion.span aria-hidden="true" layoutId={`${id}-selection`} transition={glide}
                  className="absolute inset-0 rounded-md bg-[var(--color-brand-strong)]" />
              )}
              <span className="relative">{name}</span>
            </button>
          ))}
        </div>
        <div
          key={client.id}
          id={`${id}-panel`}
          role="tabpanel"
          aria-labelledby={`${id}-${client.id}`}
          tabIndex={0}
          className="mt-3 space-y-3 overflow-y-auto overscroll-contain px-4 pb-5 text-xs leading-relaxed sm:px-5"
        >
          <p className="text-[var(--color-fg-muted)]">
            Install the Switchyard CLI on your agent’s PATH and configure your Dokploy account locally.
            Run one command or merge the MCP configuration below, then restart {client.name}.
          </p>
          <p id={`${id}-access`} className="flex items-start gap-2 rounded-lg bg-[var(--color-warn-soft)] p-2.5 text-[var(--color-warn)]">
            <ShieldAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            Only connect agents you trust. They can read secrets, deploy apps and remove services across projects.
          </p>
          <Snippet label="Switchyard CLI" text={`switchyard mcp --client ${client.id}`} />
          {client.cli && <Snippet {...client.cli} />}
          <Snippet label={client.path} text={client.config} />
        </div>
      </div>
    </div>
  );
}

function Snippet({ label, text }: { label: string; text: string }) {
  const preview = useRef<HTMLPreElement>(null);
  const [copied, flash] = useSavedFlash();
  const [failed, setFailed] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setFailed(false);
      flash();
    } catch {
      // On HTTP the browser may withhold the clipboard API. Keep keyboard copy usable.
      if (preview.current) window.getSelection()?.selectAllChildren(preview.current);
      setFailed(true);
    }
  }

  return (
    <section>
      <div className="mb-1 flex items-center justify-between gap-2">
        <h3 className="font-medium [overflow-wrap:anywhere]">{label}</h3>
        <button
          type="button"
          onClick={copy}
          aria-label={`Copy ${label}`}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-fg)]"
        >
          {copied && !failed ? <Check aria-hidden="true" className="size-3.5 text-[var(--color-ok)]" /> : <Copy aria-hidden="true" className="size-3.5" />}
          Copy
        </button>
      </div>
      <pre ref={preview} className="select-all rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-code-bg)] p-3 font-mono whitespace-pre-wrap [overflow-wrap:anywhere]"><code>{text}</code></pre>
      <p role="status" className={failed ? "mt-1 text-[var(--color-danger)]" : "sr-only"}>
        {failed ? "Could not copy. Select the text and copy it manually." : copied ? "Copied." : ""}
      </p>
    </section>
  );
}
