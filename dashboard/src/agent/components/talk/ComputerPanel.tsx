"use client";

import { useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { Boxes, FileText, Globe, RotateCcw, ShieldCheck, ShieldX, SquareTerminal } from "lucide-react";
import type { AssistantChoices, ComputerInfo } from "@/agent/lib/assistant/types";
import { api, problemText } from "@/agent/components/shell/api";
import { useAssistant } from "@/agent/components/shell/assistant";
import { cn } from "@/agent/lib/utils";
import { button, Group, PanelBody, Problem, Switch, Waiting } from "@/agent/components/shell/panel-ui";
import { useMinute } from "@/agent/components/shell/use-minute";
import { useLoad } from "@/agent/components/shell/use-load";
import { ago, bytes } from "@/agent/components/shell/words";
import { TerminalRoom } from "@/agent/components/terminal/TerminalRoom";
import { Coders } from "./Coders";
import { projectsLine } from "./doors";
import { Folders } from "./Folders";

const PATH = "/api/agent/assistant/computer";

/** Which of the owner's projects it may work in. */
function Projects() {
  const { data } = useLoad<AssistantChoices>("/api/agent/assistant/settings", { again: (event) => event.type === "apps" || (event.type === "settings" && event.area === "assistant") });
  return data && (
    <div className="flex items-center gap-3 rounded-xl border border-[var(--color-rule)] bg-[var(--color-surface)]/60 px-3.5 py-3">
      <Boxes className="size-4 shrink-0 text-[var(--color-fg-muted)]" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="text-[14px]">Your projects</p>
        <p className="break-words text-[13px] text-[var(--color-fg-muted)]">{projectsLine(data.settings.projects, data.projects)}</p>
      </div>
      <Link href="/agent/settings#assistant" aria-label="Choose the projects it may work in" className={cn(button.quiet, "-mr-1.5")}>Choose</Link>
    </div>
  );
}

/** What was run in there, the newest at the end and in view, unless the reader has scrolled up. */
function Ran({ name, lines }: { name: string; lines: ComputerInfo["terminal"] }) {
  const box = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  useLayoutEffect(() => { if (box.current && atEnd.current) box.current.scrollTop = box.current.scrollHeight; }, [lines]);
  return (
    <div
      ref={box}
      tabIndex={0}
      role="log"
      aria-label={`What ${name} ran in there`}
      onScroll={({ currentTarget: { scrollHeight, scrollTop, clientHeight } }) => { atEnd.current = scrollHeight - scrollTop - clientHeight < 40; }}
      className="max-h-72 min-h-36 overflow-auto p-3.5 font-mono text-[12px] leading-relaxed text-[#c9c9d8]"
    >
      {lines.length === 0 && <p className="text-[#8888a0]">Nothing was run in here yet.</p>}
      {lines.map((line, i) => (
        <div key={i} className="mb-2">
          <p className="whitespace-pre-wrap break-words"><span className={line.ok === false ? "text-[#ff5c5c]" : "text-[#a06bff]"}>$</span> {line.command}</p>
          {line.output && <p className="whitespace-pre-wrap break-words text-[#8f8fa6]">{line.output}</p>}
        </div>
      ))}
    </div>
  );
}

/** Its own computer, seen from outside: what runs in it, and which doors are open. */
export function ComputerPanel({ name }: { name: string }) {
  const { info } = useAssistant();
  const { data, problem, load, setData } = useLoad<ComputerInfo>(PATH, {
    every: 5_000,
    again: (event) => event.type === "step" || (event.type === "settings" && event.area === "assistant"),
  });
  const [failed, setFailed] = useState("");
  const [busy, setBusy] = useState(false);
  const [terminal, setTerminal] = useState(false);
  const now = useMinute();
  const change = async (body: { internet?: boolean; restart?: true }) => {
    setFailed("");
    setBusy(true);
    try {
      setData(await api<ComputerInfo>(PATH, { body }));
    } catch (error) {
      setFailed(problemText(error));
      void load();
    } finally {
      setBusy(false);
    }
  };
  return (
    <PanelBody
      title={`${name}'s own computer`}
      line="A closed box inside this computer. It can write and run things in there. It gets out only through the doors you open."
      action={data && info?.on && (
        <button type="button" disabled={busy} onClick={() => void change({ restart: true })} className={button.plain}><RotateCcw className="size-3.5" aria-hidden="true" /> Restart</button>
      )}
    >
      <Problem text={failed || problem} />
      {!data && !problem ? <Waiting lines={4} /> : data && (
        <>
          <div className="overflow-hidden rounded-2xl border border-[var(--color-border-strong)] bg-[#07070b] shadow-[0_24px_70px_-34px_var(--color-brand)]">
            <div className="flex items-center gap-2 border-b border-white/10 px-3.5 py-2 text-xs text-[#9a9aae]">
              <span className={cn("size-2 rounded-full", data.running ? "bg-[#3ecf8e]" : "bg-[#8888a0]")} aria-hidden="true" />
              {data.running ? "On" : "Off"}
              <span className="ml-auto flex flex-wrap justify-end gap-x-4 tabular-nums max-sm:gap-x-2.5">
                {data.cpu !== null && <span>Processor {Math.round(data.cpu * 100)}%</span>}
                {data.memory && <span>Memory {bytes(data.memory.used)}</span>}
                {data.disk !== null && <span>Files {bytes(data.disk)}</span>}
              </span>
            </div>
            <Ran name={name} lines={data.terminal} />
            {data.running && (
              <button type="button" onClick={() => setTerminal(true)} className="flex w-full items-center gap-2 border-t border-white/10 px-3.5 py-2.5 text-left text-[13px] text-[#c9c9d8] transition-colors hover:bg-white/5 hover:text-white">
                <SquareTerminal className="size-4 text-[#a06bff]" aria-hidden="true" /> Go in there yourself
              </button>
            )}
          </div>
          {terminal && <TerminalRoom title={`${name}'s own computer`} line="You are in the closed box now, with a live terminal. What you start goes on when you close this window." place={{}} onClose={() => setTerminal(false)} />}
          <Group title="Doors">
            <div className="grid gap-2">
              <div className="flex items-center gap-3 rounded-xl border border-[var(--color-rule)] bg-[var(--color-surface)]/60 px-3.5 py-3">
                <Globe className="size-4 shrink-0 text-[var(--color-fg-muted)]" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <p className="text-[14px]">The internet</p>
                  <p className="text-[13px] text-[var(--color-fg-muted)]">{data.internet ? "Open. It can look things up. Your home network stays closed." : data.hosts.length ? "Closed. Only the helpers below reach their makers." : "Closed. Nothing gets out of the box."}</p>
                </div>
                <Switch on={data.internet} label="Let it use the internet" disabled={busy} onChange={(internet) => void change({ internet })} />
              </div>
              <Projects />
              <Folders />
            </div>
          </Group>
          <Coders name={name} on={data.running} />
          <Group title="Sites it asked for" note={data.visits.length ? undefined : "none yet"}>
            <ul className="grid gap-1 text-[13.5px]">
              {data.visits.slice(0, 8).map((visit, i) => (
                <li key={i} className="flex items-start gap-2">
                  {visit.allowed ? <ShieldCheck className="mt-[3px] size-3.5 shrink-0 text-[var(--color-ok)]" aria-label="Allowed" /> : <ShieldX className="mt-[3px] size-3.5 shrink-0 text-[var(--color-danger)]" aria-label="Refused" />}
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    {visit.host}
                    {!visit.allowed && visit.reason && <span className="ml-2 text-[var(--color-fg-subtle)]">{visit.reason}</span>}
                  </span>
                  <span className="ml-auto shrink-0 pt-0.5 text-xs text-[var(--color-fg-subtle)]">{ago(visit.at, now || visit.at)}</span>
                </li>
              ))}
            </ul>
          </Group>
          {data.files.length > 0 && (
            <Group title="Its files">
              <ul className="grid gap-1 text-[13.5px]">
                {data.files.map((file) => (
                  <li key={file.path} className="flex items-start gap-2">
                    <FileText className="mt-[3px] size-3.5 shrink-0 text-[var(--color-fg-subtle)]" aria-hidden="true" />
                    <span className="min-w-0 font-mono text-[12.5px] [overflow-wrap:anywhere]">{file.path}</span>
                    <span className="ml-auto shrink-0 pt-0.5 text-xs text-[var(--color-fg-subtle)]">{bytes(file.bytes)}</span>
                  </li>
                ))}
              </ul>
            </Group>
          )}
        </>
      )}
    </PanelBody>
  );
}
