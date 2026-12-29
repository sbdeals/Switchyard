"use client";

import { apiFetch } from "@/agent/lib/api-client";

import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ChevronRight, Loader2, TerminalSquare } from "lucide-react";
import { useDirtyGuard } from "@/agent/components/DirtyGuard";
import { AnsiText } from "@/agent/components/service/AnsiText";
import { TerminalRoom } from "@/agent/components/terminal/TerminalRoom";

interface Entry {
  id: number;
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  truncated: boolean;
  error?: string;
  shellMissing?: boolean;
  notice?: string;
  details?: string;
}

interface ExecResponse {
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  truncated?: boolean;
  error?: string;
  shellMissing?: boolean;
  notice?: string;
  details?: string;
}

/**
 * One command at a time: each submitted line runs as `sh -c <cmd>` inside the
 * service's container, falling back to direct argv when sh is absent, so it also
 * works for images without a shell. "Live terminal" opens a real one, for
 * programs that ask questions or keep running.
 */
export function ConsoleTab({ appName, name = appName }: { appName: string; name?: string }) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [command, setCommand] = useState("");
  const [running, setRunning] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  const [histIdx, setHistIdx] = useState<number>(-1);
  const [draft, setDraft] = useState("");
  const [terminal, setTerminal] = useState<{ app: string } | null>(null);
  const nextId = useRef(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const hasRun = useRef(false);
  const shellMissing = entries[entries.length - 1]?.shellMissing;
  useDirtyGuard("Console", !!(histIdx === -1 ? command : draft).trim());

  // The input is disabled while a command runs, which drops focus to <body>;
  // give it back when the command finishes. Skip the initial render so the
  // tab doesn't steal focus on mount.
  useEffect(() => {
    if (!hasRun.current) {
      hasRun.current = true;
      return;
    }
    if (!running) inputRef.current?.focus();
  }, [running]);

  const stickToBottom = () =>
    requestAnimationFrame(() => {
      if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    });

  async function run(cmd: string) {
    setRunning(true);
    let entry: Entry;
    try {
      const res = await apiFetch("/api/agent/services/exec", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ app: appName, command: cmd }),
      });
      const data = (await res.json()) as ExecResponse;
      entry = {
        id: nextId.current++,
        command: cmd,
        stdout: data.stdout ?? "",
        stderr: data.stderr ?? "",
        exitCode: data.exitCode ?? null,
        truncated: data.truncated ?? false,
        error: res.ok ? undefined : data.error ?? `HTTP ${res.status}`,
        shellMissing: data.shellMissing,
        notice: data.notice,
        details: data.details,
      };
    } catch (e) {
      entry = {
        id: nextId.current++,
        command: cmd,
        stdout: "",
        stderr: "",
        exitCode: null,
        truncated: false,
        error: e instanceof Error ? e.message : String(e),
      };
    }
    setEntries((prev) => [...prev, entry]);
    setRunning(false);
    stickToBottom();
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    const cmd = command.trim();
    if (!cmd || running) return;
    setHistory((h) => [...h, cmd]);
    setHistIdx(-1);
    setCommand("");
    run(cmd);
    stickToBottom();
  }

  // Up/Down recall previous commands, like a shell.
  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowUp") {
      if (history.length === 0) return;
      e.preventDefault();
      if (histIdx === -1) setDraft(command);
      const idx = histIdx === -1 ? history.length - 1 : Math.max(0, histIdx - 1);
      setHistIdx(idx);
      setCommand(history[idx]);
    } else if (e.key === "ArrowDown") {
      if (histIdx === -1) return;
      e.preventDefault();
      const idx = histIdx + 1;
      if (idx >= history.length) {
        setHistIdx(-1);
        setCommand(draft);
      } else {
        setHistIdx(idx);
        setCommand(history[idx]);
      }
    }
  }

  return (
    <div className="flex h-full flex-col">
      <div className="mb-3 flex items-center gap-2 text-xs text-[var(--color-fg-muted)]">
        <TerminalSquare className="size-4 shrink-0" />
        {shellMissing ? <span>
          This image has no shell (distroless/scratch). Commands run directly, without pipes or
          variables: call the image&apos;s own executable by path, e.g.{" "}
          <code className="font-mono text-[var(--color-fg)]">/app --help</code>.
        </span> : <span>
          Runs <code className="font-mono text-[var(--color-fg)]">sh -c</code> inside the container.
          One command per line.
        </span>}
        {!shellMissing && (
          <button
            type="button"
            onClick={() => setTerminal({ app: appName })}
            className="ml-auto shrink-0 rounded-lg border border-[var(--color-border-strong)] px-2.5 py-1.5 font-medium text-[var(--color-fg)] hover:bg-[var(--color-surface-hover)]"
          >
            Live terminal
          </button>
        )}
      </div>
      {terminal && (
        <TerminalRoom
          title={name}
          line="A live terminal inside this app. What you start goes on when you close this window."
          place={terminal}
          onClose={() => setTerminal(null)}
        />
      )}

      <div
        ref={scrollRef}
        tabIndex={0}
        role="log"
        aria-label="Console output"
        className="flex-1 overflow-auto rounded-lg border border-[var(--color-border)] bg-[var(--color-code-bg)] p-3 font-mono text-[11px] leading-relaxed"
      >
        {entries.length === 0 ? (
          <div className="flex h-full items-center justify-center text-[var(--color-fg-subtle)]">
            Run a command included in your image (for example, /whoami --help for the whoami sample).
          </div>
        ) : (
          entries.map((en) => (
            <div key={en.id} className="mb-2">
              <div className="flex gap-1.5 text-[var(--color-fg)]">
                <ChevronRight className="mt-px size-3 shrink-0 text-[var(--color-brand)]" />
                <span className="break-all">{en.command}</span>
              </div>
              {en.stdout && (
                <pre className="whitespace-pre-wrap break-all text-[var(--color-fg-muted)]">
                  <AnsiText value={en.stdout} />
                </pre>
              )}
              {en.stderr && (
                <pre className="whitespace-pre-wrap break-all text-[var(--color-danger)]">
                  <span className="sr-only">stderr: </span>
                  <AnsiText value={en.stderr} />
                </pre>
              )}
              {en.error && (
                <pre className="whitespace-pre-wrap break-all text-[var(--color-danger)]">
                  <span className="sr-only">error: </span>
                  <AnsiText value={en.error} />
                </pre>
              )}
              {en.notice && <p className="text-[var(--color-fg-muted)]">{en.notice}</p>}
              {en.details && (
                <details className="text-[var(--color-fg-subtle)]">
                  <summary className="cursor-pointer">Details</summary>
                  <pre className="whitespace-pre-wrap break-all">{en.details}</pre>
                </details>
              )}
              {(en.exitCode ?? 0) !== 0 && en.exitCode !== null && (
                <div className="text-[10px] text-[var(--color-fg-subtle)]">
                  exit {en.exitCode}
                  {en.truncated && " · output truncated"}
                </div>
              )}
              {en.truncated && (en.exitCode ?? 0) === 0 && (
                <div className="text-[10px] text-[var(--color-fg-subtle)]">output truncated</div>
              )}
            </div>
          ))
        )}
      </div>

      <form onSubmit={submit} className="mt-3 flex items-center gap-2">
        <div className="relative flex-1">
          <ChevronRight className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[var(--color-brand)]" />
          <input
            ref={inputRef}
            value={command}
            onChange={(e) => { setCommand(e.target.value); setHistIdx(-1); }}
            onKeyDown={onKeyDown}
            placeholder="Run a command…"
            aria-label="Command to run in the container"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            disabled={running}
            className="w-full rounded-lg border border-[var(--color-border-control)] bg-[var(--color-surface)] py-1.5 pl-8 pr-3 font-mono text-xs outline-none focus:border-[var(--color-brand)] focus-visible:ring-2 focus-visible:ring-[var(--color-brand)]/50 disabled:opacity-50"
          />
        </div>
        <button
          type="submit"
          aria-label="Run command"
          disabled={running || !command.trim()}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--color-brand-strong)] px-3 py-2 text-xs font-medium text-white hover:bg-[var(--color-brand-deep)] disabled:opacity-40"
        >
          {running ? <Loader2 className="size-3.5 animate-spin" /> : "Run"}
        </button>
      </form>
    </div>
  );
}
