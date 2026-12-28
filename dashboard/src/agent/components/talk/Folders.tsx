"use client";

import { useEffect, useRef, useState } from "react";
import { FolderOpen, Plus, TriangleAlert } from "lucide-react";
import type { FolderDoors } from "@/agent/lib/assistant/types";
import { api, problemText } from "@/agent/components/shell/api";
import { useAssistant } from "@/agent/components/shell/assistant";
import { button, field, Problem, Switch } from "@/agent/components/shell/panel-ui";
import { useLoad } from "@/agent/components/shell/use-load";
import { cn } from "@/agent/lib/utils";

const PATH = "/api/agent/assistant/folders";

/** The folders of this computer that are open for the assistant, and a way to open one. */
export function Folders() {
  const { info } = useAssistant();
  const { data, problem, setData, load } = useLoad<FolderDoors>(PATH, { again: (event) => event.type === "settings" && event.area === "assistant" });
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState("");
  const [failed, setFailed] = useState("");

  const ask = async (what: string, path: string, init: Parameters<typeof api>[1]): Promise<boolean> => {
    setBusy(what);
    setFailed("");
    try {
      setData(await api<FolderDoors>(path, init));
      return true;
    } catch (error) {
      setFailed(problemText(error));
      void load();
      return false;
    } finally {
      setBusy("");
    }
  };
  const folders = data?.folders ?? [];

  return (
    <div className="grid gap-2">
      {folders.length > 0 && (
        <ul className="grid grid-cols-1 gap-2">
          {folders.map(({ name, path, write }) => (
            <li key={path} className={cn("flex items-center gap-x-3 gap-y-2 rounded-xl border border-[var(--color-rule)] bg-[var(--color-surface)]/60 px-3.5 py-3 max-sm:flex-wrap", busy === path && "opacity-60")}>
              <FolderOpen className="size-4 shrink-0 text-[var(--color-brand)]" aria-hidden="true" />
              <div className="min-w-0 flex-1 max-sm:basis-[calc(100%-1.75rem)]">
                <p className="truncate text-[14px]">{name}</p>
                <p className="font-mono text-[12px] text-[var(--color-fg-muted)] [overflow-wrap:anywhere]">{path}</p>
              </div>
              <span className="text-[13px] text-[var(--color-fg-muted)] max-sm:ml-7 max-sm:mr-auto" aria-hidden="true">{write ? "Reads and changes" : "Only reads"}</span>
              <Switch on={write} label={`It may also change files in ${name}`} disabled={busy !== ""} onChange={(on) => void ask(path, PATH, { body: { path, write: on } })} />
              <button type="button" disabled={busy !== ""} onClick={() => void ask(path, `${PATH}?name=${encodeURIComponent(name)}`, { method: "DELETE" })} className={cn(button.quiet, "-mr-1.5")} aria-label={`Close ${name}`}>Close</button>
            </li>
          ))}
        </ul>
      )}
      {folders.some(({ write }) => write) && (
        <p className="px-1 text-[13px] text-[var(--color-fg-muted)]">
          {info?.care === "final" ? "It can replace, move or delete files without asking you." : "It asks you before it replaces, moves or deletes a file."} Replaced and deleted files stay in the folder’s trash for 30 days. Coding instruction files such as AGENTS.md and CLAUDE.md stay read-only.
        </p>
      )}
      {folders.length > 0 && data?.internet && (
        <p className="flex items-start gap-2 rounded-xl border border-[var(--color-ask-border)] bg-[var(--color-ask-bg)] px-3.5 py-2.5 text-[13px] leading-relaxed text-[var(--color-ask-fg)]">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          The internet is open as well. A bad website could trick it into sending out what it reads in your folders. Close one of the two when you don’t need it.
        </p>
      )}
      <Problem text={failed || problem} />
      {adding
        ? <OpenOne busy={busy !== ""} onClose={() => setAdding(false)} onOpen={async (path, write) => { if (await ask("new", PATH, { body: { path, write } })) setAdding(false); }} />
        : <div><button type="button" onClick={() => { setFailed(""); setAdding(true); }} className={button.plain}><Plus className="size-3.5" aria-hidden="true" /> Open a folder</button></div>}
    </div>
  );
}

/** "Downloads", or "Downloads of kim" if there are two of them. */
function shortName(path: string, all: readonly string[]): string {
  const parts = (one: string) => one.split(/[\\/]/);
  const [parent, name] = parts(path).slice(-2);
  return all.filter((one) => parts(one).at(-1) === name).length > 1 && parent ? `${name} of ${parent}` : name;
}

/** Which folder of this computer: written down, or chosen from those that people usually have. */
export function FolderField({ path, placeholder, onChange }: { path: string; placeholder: string; onChange: (path: string) => void }) {
  const [suggestions, setSuggestions] = useState<string[] | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    const request = new AbortController();
    api<{ suggestions: string[] }>(`${PATH}?suggest=1`, { signal: request.signal })
      .then((found) => setSuggestions(found.suggestions))
      .catch(() => { if (!request.signal.aborted) setSuggestions([]); });
    return () => request.abort();
  }, []);
  return (
    <>
      <label className="grid gap-1.5 text-[13px] text-[var(--color-fg-muted)]">
        Which folder of this computer?
        <input ref={input} value={path} onChange={(event) => onChange(event.target.value)} spellCheck={false} autoComplete="off" placeholder={placeholder} className={cn(field, "font-mono text-[13px] text-[var(--color-fg)]")} />
      </label>
      {suggestions === null && <p role="status" className="text-[13px] text-[var(--color-fg-subtle)]">Looking for your folders…</p>}
      {!!suggestions?.length && (
        <ul className="flex flex-wrap gap-1.5" aria-label="Folders on this computer">
          {suggestions.map((one) => (
            <li key={one}>
              <button
                type="button" title={one} aria-pressed={path === one} onClick={() => onChange(one)}
                className={cn("rounded-full border px-3 py-1 text-[13px] transition-colors", path === one ? "border-[var(--color-brand)] bg-[var(--color-brand)]/10" : "border-[var(--color-border-strong)] hover:border-[var(--color-border-control)]")}
              >
                {shortName(one, suggestions)}
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function OpenOne({ busy, onOpen, onClose }: { busy: boolean; onOpen: (path: string, write: boolean) => Promise<void>; onClose: () => void }) {
  const [path, setPath] = useState("");
  const [write, setWrite] = useState(false);
  return (
    <form
      className="grid gap-3 rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-surface)]/60 p-3.5"
      onSubmit={(event) => { event.preventDefault(); if (path.trim() && !busy) void onOpen(path.trim(), write); }}
    >
      <FolderField path={path} placeholder="/home/you/Documents" onChange={setPath} />
      <div className="flex items-center justify-between gap-3">
        <p className="text-[13.5px]">It may also change files in there</p>
        <Switch on={write} label="It may also change files in there" onChange={setWrite} />
      </div>
      <div className="flex gap-2">
        <button type="submit" disabled={busy || !path.trim()} className={button.strong}>{busy ? "Opening…" : "Open it"}</button>
        <button type="button" disabled={busy} onClick={onClose} className={button.quiet}>Cancel</button>
      </div>
    </form>
  );
}
