"use client";

import { useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { BookmarkPlus, Search, X } from "lucide-react";
import { MAX_LOG_QUERY_LENGTH } from "@/lib/log-explorer";
import { LOG_PRESETS, MAX_SAVED_QUERIES, savedLogQueries } from "@/lib/log-saved-queries";
import { cn } from "@/lib/utils";

const examples = ["@level:warn|error", "@service:api", "status:>=500", "-exclude", '"exact phrase"', "/timeout|retry/i"];
const updated = "switchyard-log-filters-changed";
const pill = "rounded-full px-2 py-1 text-[11px] hover:text-[var(--color-brand)] aria-pressed:bg-[var(--color-brand)]/10 aria-pressed:text-[var(--color-brand)]";

function subscribe(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener(updated, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(updated, onChange);
  };
}

function readFilterStorage(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function LogQueryBar({ label, projectId, value, onChange, error, children }: {
  label: string;
  projectId: string;
  value: string;
  onChange: (value: string) => void;
  error: string | null;
  children?: ReactNode;
}) {
  const [hints, setHints] = useState(false);
  const [storageError, setStorageError] = useState(false);
  const hintId = useId();
  const errorId = useId();
  const input = useRef<HTMLInputElement>(null);
  const key = `switchyard:log-filters:${projectId}`;
  const raw = useSyncExternalStore(subscribe, () => readFilterStorage(key), () => null);
  const saved = useMemo(() => savedLogQueries(raw), [raw]);
  const current = value.trim();
  const canSave = current && !error && !saved.includes(current) && !LOG_PRESETS.some((item) => item.query === current);

  function updateSaved(queries: string[]) {
    try {
      localStorage.setItem(key, JSON.stringify(queries));
      window.dispatchEvent(new Event(updated));
      setStorageError(false);
    } catch {
      setStorageError(true);
    }
  }

  function toggle(query: string) {
    onChange(current === query ? "" : query);
  }

  return (
    <div className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <div
          className="relative min-w-[min(100%,12rem)] flex-1"
          data-escape-handled={hints || value ? "" : undefined}
          onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setHints(false); }}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || (!hints && !value)) return;
            event.preventDefault();
            event.stopPropagation();
            if (!hints) onChange("");
            input.current?.focus();
            setHints(false);
          }}
        >
          <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-[var(--color-fg-subtle)]" />
          <input
            ref={input}
            type="search"
            aria-label={label}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? errorId : hints ? hintId : undefined}
            autoComplete="off"
            spellCheck={false}
            maxLength={MAX_LOG_QUERY_LENGTH}
            value={value}
            placeholder="Search logs or enter RailQL…"
            onFocus={() => setHints(true)}
            onChange={(event) => { setHints(false); onChange(event.target.value); }}
            className="w-full rounded-lg border border-[var(--color-border-control)] bg-[var(--color-surface)] py-2 pl-8 pr-3 text-xs outline-none focus:border-[var(--color-brand)] focus-visible:ring-2 focus-visible:ring-[var(--color-brand)]/50"
          />
          {hints && (
            <div className="absolute top-full left-0 z-20 mt-1 w-full max-w-sm rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] p-3 text-[11px] text-[var(--color-fg-muted)] shadow-lg">
              <p id={hintId} className="mb-2">RailQL matches all terms. Choose an example to add it.</p>
              <div className="flex flex-wrap gap-1">
                {examples.map((example) => {
                  const next = current ? `${current} ${example}` : example;
                  return (
                    <button
                      key={example}
                      type="button"
                      disabled={next.length > MAX_LOG_QUERY_LENGTH}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => { onChange(next); input.current?.focus(); setHints(false); }}
                      className="rounded bg-[var(--color-surface)] px-1.5 py-1 font-mono hover:text-[var(--color-brand)]"
                    >{example}</button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
        {children}
      </div>
      <div className="flex flex-wrap items-center gap-1 text-[var(--color-fg-muted)]" role="group" aria-label="Log filters">
        {LOG_PRESETS.map(({ label, query }) => (
          <button key={query} type="button" title={query} aria-pressed={current === query} onClick={() => toggle(query)} className={cn(pill, "bg-[var(--color-surface)]")}>
            {label}
          </button>
        ))}
        {saved.map((query) => (
          <span key={query} className="inline-flex min-w-0 items-center rounded-full bg-[var(--color-surface)]">
            <button type="button" title={query} aria-pressed={current === query} onClick={() => toggle(query)} className={cn(pill, "max-w-40 truncate font-mono")}>{query}</button>
            <button
              type="button"
              aria-label={`Delete saved filter ${query}`}
              onClick={() => updateSaved(saved.filter((item) => item !== query))}
              className="rounded-full p-1.5 hover:text-[var(--color-danger)]"
            ><X aria-hidden="true" className="size-3" /></button>
          </span>
        ))}
        {canSave && (saved.length < MAX_SAVED_QUERIES ? (
          <button type="button" title="Save for this project in this browser" onClick={() => updateSaved([...saved, current])} className={cn(pill, "inline-flex items-center gap-1")}>
            <BookmarkPlus aria-hidden="true" className="size-3" /> Save filter
          </button>
        ) : <span className="text-[11px]">Remove a saved filter to add another.</span>)}
      </div>
      {error && <p id={errorId} role="status" className="text-xs text-[var(--color-warn)]">{error}</p>}
      {storageError && <p role="status" className="text-xs text-[var(--color-warn)]">Could not update filters in this browser.</p>}
    </div>
  );
}
