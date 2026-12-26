"use client";

import { useEffect, useId, useMemo, useState } from "react";
import { motion } from "framer-motion";
import { ArrowUpRight, Command, FolderGit2, Layers, Search, Star } from "lucide-react";
import { searchCommands, type CommandTarget, type PaletteCommand, type PaletteScope } from "@/lib/command-palette";
import { useDialogFocus } from "./use-focus-trap";
import { useTheme } from "./ThemeProvider";

export function CommandPalette({ onClose, onSelect, projects, favorites, selected: service, services }: PaletteScope & {
  onClose: () => void;
  onSelect: (target: CommandTarget) => void;
}) {
  const id = useId();
  const dialog = useDialogFocus<HTMLDivElement>(onClose);
  const { theme, setPreference } = useTheme();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const commands = useMemo(() => searchCommands({ projects, services, favorites, selected: service }, query),
    [projects, services, favorites, service, query]);
  const options = commands.slice(0, 60);
  const selected = Math.min(index, options.length - 1);
  const activeId = selected < 0 ? undefined : `${id}-option-${selected}`;
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  function choose(target: PaletteCommand["target"]) {
    onClose();
    if (target.kind === "theme") setPreference(theme === "dark" ? "light" : "dark");
    else onSelect(target);
  }

  return (
    <div className="fixed inset-0 z-[120] flex items-start justify-center px-4 pt-[12dvh]">
      <div aria-hidden="true" className="absolute inset-0 bg-black/45 backdrop-blur-sm" onClick={onClose} />
      <motion.div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        initial={{ opacity: 0, y: -6, scale: 0.99 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ duration: 0.14 }}
        className="relative flex max-h-[72dvh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] shadow-2xl"
      >
        <div className="flex items-center gap-3 border-b border-[var(--color-border)] px-4 py-3">
          <Search aria-hidden="true" className="size-4 shrink-0 text-[var(--color-fg-subtle)]" />
          <input
            data-autofocus
            role="combobox"
            aria-label="Search commands"
            aria-autocomplete="list"
            aria-controls={id}
            aria-expanded="true"
            aria-activedescendant={activeId}
            autoComplete="off"
            placeholder="Search projects, services and actions…"
            className="min-w-0 flex-1 bg-transparent py-1 text-sm outline-none"
            value={query}
            onChange={(event) => { setQuery(event.target.value); setIndex(0); }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || !options.length) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                setIndex((selected + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
              } else if (event.key === "Enter") {
                event.preventDefault();
                choose(options[selected].target);
              }
            }}
          />
          <button type="button" onClick={onClose} aria-label="Close command palette" className="rounded border border-[var(--color-border-strong)] px-1.5 py-1 text-xs text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)]">Esc</button>
        </div>
        <ul id={id} role="listbox" aria-label="Commands" className="min-h-0 overflow-y-auto overscroll-contain p-2">
          {options.map(({ label, detail, favorite, status, target }, i) => {
            const Icon = favorite ? Star : target.kind === "project" ? target.environmentId ? Layers : FolderGit2
              : target.kind === "service" || target.kind === "platform" ? ArrowUpRight : Command;
            return (
              <li
                role="option"
                aria-selected={i === selected}
                id={`${id}-option-${i}`}
                key={`${target.kind}-${i}`}
                onClick={() => choose(target)}
                onMouseMove={() => setIndex(i)}
                className="flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2.5 text-sm aria-selected:bg-[var(--color-brand-soft)]"
              >
                {status ? <span className="grid size-4 shrink-0 place-items-center">
                  <span className="size-2 rounded-full" style={{ backgroundColor: status.color }} title={status.label} />
                  <span className="sr-only">{status.label}</span>
                </span> : <Icon aria-hidden="true" className="size-4 shrink-0 text-[var(--color-fg-muted)]" fill={favorite ? "var(--color-warn)" : "none"} />}
                <span className="truncate">{label}</span>
                <span className="ml-auto max-w-[55%] truncate text-xs text-[var(--color-fg-muted)]">{detail}</span>
              </li>
            );
          })}
        </ul>
        {!options.length && <p role="status" className="p-6 text-center text-sm text-[var(--color-fg-muted)]">No matching commands</p>}
        <div className="flex justify-between border-t border-[var(--color-border)] px-4 py-2 text-xs text-[var(--color-fg-subtle)]">
          <span>↑ ↓ Move · Enter Select</span>
          <span role="status">{commands.length > options.length ? `First ${options.length} of ${commands.length} · Type to refine` : `${commands.length} results`}</span>
        </div>
      </motion.div>
    </div>
  );
}
