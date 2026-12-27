"use client";

import { useEffect, useId, useMemo, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { motion } from "framer-motion";
import { CornerDownLeft, Search, X } from "lucide-react";
import { useDialogFocus } from "@/components/use-focus-trap";
import { reveal } from "@/lib/motion";
import { SHORTCUTS } from "@/lib/shortcuts";

export type Command = {
  id: string;
  label: string;
  group: string;
  hint?: string;
  keywords?: string;
  run: () => void;
  disabledReason?: string;
};

function normalize(value: string) {
  return value.toLowerCase().normalize("NFKD").replace(/\p{Mark}/gu, "")
    .replace(/[\s/_-]+/g, " ").trim();
}

/** Keep the authored order for ties. Favor names over incidental matches in help text. */
export function matchCommands(commands: Command[], query: string) {
  const phrase = normalize(query);
  if (!phrase) return commands;
  const terms = phrase.split(" ");
  const ranks: Command[][] = [[], [], [], [], []];
  for (const command of commands) {
    const label = normalize(command.label);
    const aliases = normalize(command.keywords ?? "");
    const text = label + " " + aliases + " " + normalize(command.group + " " + (command.hint ?? ""));
    if (!terms.every((term) => text.includes(term))) continue;
    const rank = label === phrase ? 0 : label.startsWith(phrase) ? 1 : label.includes(phrase) ? 2
      : aliases.includes(phrase) ? 3 : 4;
    ranks[rank].push(command);
  }
  return ranks.flat();
}

export function nextCommandIndex(commands: Command[], current: number, direction: 1 | -1) {
  const start = current < 0 && direction === -1 ? 0 : current;
  for (let step = 1; step <= commands.length; step++) {
    const index = (start + direction * step + commands.length) % commands.length;
    if (commands[index].disabledReason === undefined) return index;
  }
  return -1;
}

type Shortcut = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" |
  "repeat" | "isComposing" | "defaultPrevented">;

export function paletteShortcut(event: Shortcut) {
  return !event.defaultPrevented && !event.isComposing && !event.repeat && !event.altKey &&
    !event.shiftKey && event.ctrlKey !== event.metaKey && event.key.toUpperCase() === SHORTCUTS.tools.keys[0];
}

// A service drawer participates in guarded navigation. Never interrupt a confirmation,
// a draft dialog, or a nested menu with a second navigation request.
function blocked() {
  return !!document.querySelector(
    'dialog[open], [role="alertdialog"], [role="menu"], [role="combobox"][aria-expanded="true"], ' +
    '[role="dialog"]:not([data-service-drawer]), [aria-modal="true"]:not([data-service-drawer])',
  );
}

export function CommandPalette({ commands }: { commands: Command[] | (() => Command[]) }) {
  const [open, setOpen] = useState(false);
  const id = useId();

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (!paletteShortcut(event) || (!open && blocked())) return;
      event.preventDefault();
      setOpen(!open);
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <>
      <button
        type="button" aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
        aria-keyshortcuts="Meta+K Control+K" title="More tools (⌘K or Ctrl+K)"
        onClick={() => { if (!blocked()) setOpen(true); }}
        className="inline-flex min-h-9 shrink-0 items-center justify-center gap-2 rounded-lg border border-border-strong bg-surface px-2.5 text-sm font-medium text-fg hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet max-lg:min-h-10"
      >
        <Search aria-hidden className="size-3.5 text-fg-muted" />
        More tools
        <kbd aria-hidden className="rounded border border-border-strong px-1 font-sans text-xs text-fg-muted max-sm:hidden">⌘K</kbd>
      </button>
      {open && createPortal(
        <CommandDialog id={id} commands={typeof commands === "function" ? commands() : commands} onClose={() => setOpen(false)} />,
        document.body,
      )}
    </>
  );
}

export function CommandDialog({ id, commands, onClose }: {
  id: string;
  commands: Command[];
  onClose: () => void;
}) {
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string>();
  const matches = useMemo(() => matchCommands(commands, query), [commands, query]);
  const selectedIndex = matches.findIndex((command) => command.id === selected && command.disabledReason === undefined);
  const active = selectedIndex < 0 ? nextCommandIndex(matches, -1, 1) : selectedIndex;
  const activeId = active < 0 ? undefined : id + "-option-" + active;

  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId, query]);

  function choose(command?: Command) {
    if (!command || command.disabledReason !== undefined) return;
    // Release the focus trap before a guarded jump focuses its own target.
    flushSync(onClose);
    command.run();
  }

  return (
    <motion.div
      className="fixed inset-0 z-[90] flex items-start justify-center bg-black/50 px-3 pt-[12dvh] backdrop-blur-sm"
      initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={reveal}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <motion.div
        id={id} ref={dialogRef} role="dialog" aria-modal="true" aria-label="More tools"
        initial={{ y: -8 }} animate={{ y: 0 }} transition={reveal}
        className="flex max-h-[78dvh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-border-strong bg-bg-elevated text-fg shadow-2xl"
      >
        <div className="flex shrink-0 items-center gap-3 border-b border-border-strong px-4 py-2 focus-within:border-violet">
          <Search aria-hidden className="size-5 shrink-0 text-fg-muted" />
          <input
            data-autofocus role="combobox" aria-label="Search tools and actions" aria-autocomplete="list"
            aria-expanded="true" aria-controls={id + "-list"} aria-activedescendant={activeId}
            autoComplete="off" spellCheck={false} placeholder="Search tools and actions" maxLength={150}
            className="h-10 min-w-0 flex-1 bg-transparent text-base outline-none"
            value={query} onChange={(event) => { setQuery(event.target.value); setSelected(undefined); }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
              if (event.key === "Enter") {
                event.preventDefault();
                if (!event.repeat) choose(matches[active]);
              } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const index = nextCommandIndex(matches, active, event.key === "ArrowDown" ? 1 : -1);
                setSelected(matches[index]?.id);
              }
            }}
          />
          <button
            type="button" aria-label="Close tools" onClick={onClose}
            className="grid size-10 place-items-center rounded-lg text-fg-muted hover:bg-surface-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-violet"
          >
            <X aria-hidden className="size-4" />
          </button>
        </div>
        <ul id={id + "-list"} role="listbox" aria-label="Tools and actions" className="min-h-0 overflow-y-auto overscroll-contain p-2">
          {matches.map((command, index) => (
            <li
              key={command.id} id={id + "-option-" + index} role="option" aria-selected={active === index}
              aria-disabled={command.disabledReason !== undefined}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(command)}
              className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border-l-2 border-transparent px-3 py-2 text-sm aria-selected:border-violet aria-selected:bg-surface-hover aria-disabled:cursor-not-allowed aria-disabled:text-fg-muted hover:bg-surface"
            >
              <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <div className="font-medium">{command.label}</div>
                {(command.disabledReason || command.hint) && (
                  <p className="mt-0.5 text-xs text-fg-muted">{command.disabledReason ?? command.hint}</p>
                )}
              </div>
              <span className="max-w-[35%] text-right text-xs text-fg-muted [overflow-wrap:anywhere]">{command.group}</span>
              <span aria-hidden className="size-4 shrink-0 text-violet">
                {active === index && <CornerDownLeft className="size-4" />}
              </span>
            </li>
          ))}
        </ul>
        <div role="status" className={matches.length ? "sr-only" : "px-6 pb-8 pt-4 text-center text-sm text-fg-muted"}>
          {matches.length === 1 ? "1 result" : matches.length ? `${matches.length} results`
            : "No matching tools. Try a shorter name or clear your search."}
        </div>
        <div className="flex shrink-0 gap-4 border-t border-border-strong px-5 py-3 text-xs text-fg-muted max-sm:hidden">
          <span>↑ ↓ Move</span><span>Enter to open</span><span className="ml-auto">Esc to close</span>
        </div>
      </motion.div>
    </motion.div>
  );
}
