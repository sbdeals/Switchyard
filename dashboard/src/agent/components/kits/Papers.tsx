"use client";

import { ArrowUpRight, Check, LoaderCircle, X } from "lucide-react";
import { TAKES } from "@/agent/lib/kits/catalogue";
import type { Incoming } from "@/agent/lib/kits/types";
import { api } from "@/agent/components/shell/api";
import { DropArea, useDrop } from "@/agent/components/shell/DropArea";
import { button } from "@/agent/components/shell/panel-ui";
import { sender, useSending } from "@/agent/components/shell/send-files";
import { useLoad } from "@/agent/components/shell/use-load";
import { cn } from "@/agent/lib/utils";

const PATH = "/api/agent/kits/papers";
/** They go on while the owner looks at another page. */
const papersOnTheWay = sender((file, signal) => api<{ paper: Incoming }>(`${PATH}?${new URLSearchParams({ name: file.name })}`, { body: file, signal }));
const SHOWN = 8;

/** Papers and photos of papers. Reading one takes a while, so the list says how far each is. */
export function AddPapers() {
  const sending = useSending(papersOnTheWay).filter(({ state }) => state !== "done");
  const { data } = useLoad<{ papers: Incoming[] }>(PATH, { again: (event) => event.type === "settings" && event.area === "papers" });
  const { over, area } = useDrop(TAKES.papers, papersOnTheWay.add);
  const papers = data?.papers.filter(({ state }, i) => state === "reading" || i < SHOWN) ?? [];
  const reading = papers.filter(({ state }) => state === "reading").length;

  return (
    <div {...area} className="grid grid-cols-1 gap-2.5">
      <DropArea over={over} accept="application/pdf,image/*,.txt,.eml" title="Drop papers here, or choose them" line={<>PDFs, scans and photos.<span className="hidden [@media(pointer:coarse)]:inline"> You can take a picture of a paper right here.</span></>} onFiles={papersOnTheWay.add} />
      {(sending.length > 0 || papers.length > 0) && (
        <ul className="grid grid-cols-1" aria-label="Papers you put in">
          {sending.map(({ id, file, state, problem }) => (
            <Line key={`s${id}`} name={file.name} state={state === "failed" ? "failed" : "going"} words={state === "failed" ? problem : state === "going" ? "on its way" : "waits"}>
              <button type="button" onClick={() => papersOnTheWay.forget(id)} title={state === "failed" ? "Take it out of this list" : "Stop"} className={cn(button.quiet, "-mr-1.5 px-1.5")}>
                <X className="size-3.5" aria-hidden="true" /><span className="sr-only">{state === "failed" ? `Take ${file.name} out of this list` : `Stop sending ${file.name}`}</span>
              </button>
            </Line>
          ))}
          {papers.map(({ id, name, state, title, url, problem }) => (
            <Line key={id} name={name} state={state === "failed" ? "failed" : state === "reading" ? "going" : "done"} words={state === "failed" ? problem : state === "reading" ? "is being read" : state === "already" ? "You already have this one" : title === name.replace(/\.\w+$/, "") ? "In" : `In, as “${title}”`}>
              {url && <a href={url} target="_blank" rel="noreferrer" className={cn(button.quiet, "-mr-1.5")} aria-label={`Open ${title || name}`}>Open <ArrowUpRight className="size-3.5" aria-hidden="true" /></a>}
            </Line>
          ))}
        </ul>
      )}
      {reading > 1 && <p className="px-1 text-[13px] text-[var(--color-fg-muted)]">They are read one after the other. You can leave this page meanwhile.</p>}
    </div>
  );
}

function Line({ name, state, words, children }: { name: string; state: "going" | "done" | "failed"; words: string; children?: React.ReactNode }) {
  return (
    <li className="flex min-h-10 items-center gap-2.5 border-b border-[var(--color-rule)] px-1 py-1 text-[13.5px] last:border-0">
      {state === "done" ? <Check className="size-4 shrink-0 text-[var(--color-ok)]" aria-hidden="true" />
        : state === "failed" ? <X className="size-4 shrink-0 text-[var(--color-danger)]" aria-hidden="true" />
          : <LoaderCircle className="size-4 shrink-0 animate-spin text-[var(--color-brand)]" aria-hidden="true" />}
      <span className="min-w-0 flex-1 sm:flex sm:items-baseline sm:gap-2.5">
        <span className="block min-w-0 truncate sm:max-w-[45%]" title={name}>{name}</span>
        <span role={state === "failed" ? "alert" : undefined} className={cn("block min-w-0 text-[13px] sm:flex-1", state === "failed" ? "text-[var(--color-danger)]" : "truncate text-[var(--color-fg-muted)]")} title={words}>{words}</span>
      </span>
      {children}
    </li>
  );
}
