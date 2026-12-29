"use client";

import { useState } from "react";
import { Check, FolderOpen, LoaderCircle, Plus, RotateCw, X } from "lucide-react";
import { TAKES } from "@/agent/lib/kits/catalogue";
import type { PartView } from "@/agent/lib/kits/types";
import { api } from "@/agent/components/shell/api";
import { DropArea, useDrop } from "@/agent/components/shell/DropArea";
import { button, field, Problem } from "@/agent/components/shell/panel-ui";
import { useSending } from "@/agent/components/shell/send-files";
import { bytes } from "@/agent/components/shell/words";
import { FolderField } from "@/agent/components/talk/Folders";
import { cn } from "@/agent/lib/utils";
import { ToCopy } from "./parts";
import { filmsOnTheWay } from "./send-film";
import { useAct } from "./use-act";

const FOLDER = "/api/agent/kits/films/folder";

/** How the owner's films get in: from here, or a folder of this computer that is shown as it is. */
export function AddFilms({ part: { folders }, busy }: { part: PartView; busy: boolean }) {
  const onTheWay = useSending(filmsOnTheWay);
  const { over, area } = useDrop(TAKES.films, filmsOnTheWay.add);
  const [adding, setAdding] = useState(false);
  const [path, setPath] = useState("");
  const { busy: asking, problem, act } = useAct();
  const wait = busy || asking;

  return (
    <div {...area} className="grid grid-cols-1 gap-2.5">
      <DropArea over={over} accept="video/*,.mkv,.srt,.ass,.ssa,.vtt" title="Drop films here, or choose them" line="Of any size. They are copied to this computer, and go on after a break. Keep yours: the nightly copies leave films out." onFiles={filmsOnTheWay.add} />
      {onTheWay.length > 0 && (
        <ul className="grid grid-cols-1 gap-1" aria-label="Films on their way">
          {onTheWay.map(({ id, file, state, at, problem: why }) => {
            const percent = Math.floor((at / Math.max(file.size, 1)) * 100);
            return (
              <li key={id} className="rounded-lg px-1 py-1.5">
                <div className="flex items-center gap-2.5 text-[13.5px]">
                  {state === "done" ? <Check className="size-4 shrink-0 text-[var(--color-ok)]" aria-hidden="true" />
                    : state === "failed" ? <X className="size-4 shrink-0 text-[var(--color-danger)]" aria-hidden="true" />
                      : <LoaderCircle className={cn("size-4 shrink-0 text-[var(--color-fg-subtle)]", state === "going" && "animate-spin text-[var(--color-brand)]")} aria-hidden="true" />}
                  <span className="min-w-0 flex-1 truncate" title={file.name}>{file.name}</span>
                  <span className="shrink-0 tabular-nums text-[var(--color-fg-muted)]">{state === "going" ? `${percent}% of ${bytes(file.size)}` : state === "waiting" ? "waits" : state === "done" ? "In" : ""}</span>
                  {state === "failed" && <button type="button" onClick={() => filmsOnTheWay.again(id)} className={button.quiet}><RotateCw className="size-3.5" aria-hidden="true" /> Go on</button>}
                  <button type="button" onClick={() => filmsOnTheWay.forget(id)} title={state === "going" || state === "waiting" ? "Stop" : "Take it out of this list"} className={cn(button.quiet, "-mr-1.5 px-1.5")}>
                    <X className="size-3.5" aria-hidden="true" /><span className="sr-only">{state === "going" || state === "waiting" ? `Stop sending ${file.name}` : `Take ${file.name} out of this list`}</span>
                  </button>
                </div>
                {state === "going" && (
                  <div role="progressbar" aria-label={file.name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="ml-6.5 mt-1 h-1 overflow-hidden rounded-full bg-[var(--color-surface-hover)]">
                    <div className="h-full rounded-full bg-[var(--color-brand)] transition-[width] duration-300" style={{ width: `${percent}%` }} />
                  </div>
                )}
                {why && <p role="alert" className="ml-6.5 mt-0.5 text-[13px] text-[var(--color-danger)]">{why}</p>}
              </li>
            );
          })}
        </ul>
      )}
      {folders.length > 0 && (
        <ul className="grid grid-cols-1 gap-2" aria-label="Folders whose films are shown">
          {folders.map(({ name, path: where }) => (
            <li key={where} className="flex items-center gap-3 rounded-xl border border-[var(--color-rule)] px-3.5 py-2.5">
              <FolderOpen className="size-4 shrink-0 text-[var(--color-brand)]" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-[14px]">{name}</p>
                <p className="truncate font-mono text-[12px] text-[var(--color-fg-muted)]" title={where}>{where}</p>
              </div>
              <button type="button" disabled={wait} onClick={() => void act(() => api(FOLDER, { method: "DELETE", body: { name } }))} className={cn(button.quiet, "-mr-1.5")} aria-label={`Don't show the films in ${name} anymore`}>Don’t show it</button>
            </li>
          ))}
        </ul>
      )}
      {adding ? (
        <form
          className="grid gap-3 rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-bg)]/50 p-3.5"
          onSubmit={(event) => { event.preventDefault(); void act(() => api(FOLDER, { body: { path: path.trim() } })).then((ok) => { if (ok) { setAdding(false); setPath(""); } }); }}
        >
          <FolderField path={path} placeholder="/home/you/Videos" onChange={setPath} />
          <p className="text-[13px] leading-relaxed text-[var(--color-fg-muted)]">Its films stay where they are, and nothing in there is changed. New ones in it show up by themselves. Jellyfin starts again for this, which takes about a minute.</p>
          <Problem text={problem} />
          <div className="flex gap-2">
            <button type="submit" disabled={wait || !path.trim()} className={button.strong}>Show its films</button>
            <button type="button" disabled={asking} onClick={() => setAdding(false)} className={button.quiet}>Cancel</button>
          </div>
        </form>
      ) : (
        <>
          <Problem text={problem} />
          <div><button type="button" disabled={wait} onClick={() => setAdding(true)} className={button.plain}><Plus className="size-3.5" aria-hidden="true" /> Show a folder of this computer</button></div>
        </>
      )}
    </div>
  );
}

const AT_HOME = "https://github.com/sbdeals/switchyard/blob/main/docs/cli.md#your-phone-and-television-at-home";

/** A television, a phone or a browser at home: an address to type once, and six digits instead of a password. */
export function Screens({ address }: { address: string | null }) {
  const [code, setCode] = useState("");
  const [done, setDone] = useState(false);
  const { busy, problem, act } = useAct();
  if (!address) {
    return (
      <p className="text-[14px] leading-relaxed">
        Only this computer itself can open your films right now, so a television can’t reach them.{" "}
        <a href={AT_HOME} target="_blank" rel="noreferrer" className="text-[var(--color-brand)] underline underline-offset-[3px]">How to open Switchyard to your home network</a>
      </p>
    );
  }
  return (
    <ol className="grid list-decimal gap-4 pl-5 text-[14px] leading-relaxed marker:text-[var(--color-fg-subtle)]">
      <li>Get the Jellyfin app on the television, tablet or phone. It is free. A web browser works as well.</li>
      <li>
        It asks for a server. Type this once:
        <div className="mt-1.5"><ToCopy label="the address" value={address} large /></div>
      </li>
      <li>
        Choose “Use Quick Connect” there. It shows six digits. Type them here, and it is in without a password.
        <form
          className="mt-2 flex flex-wrap items-center gap-2"
          onSubmit={(event) => { event.preventDefault(); setDone(false); void act(() => api("/api/agent/kits/films/screen", { body: { code } })).then((ok) => { if (ok) { setCode(""); setDone(true); } }); }}
        >
          <input
            value={code} onChange={(event) => { setCode(event.target.value); setDone(false); }} aria-label="The six digits" inputMode="numeric" autoComplete="off" maxLength={9} placeholder="123 456"
            className={cn(field, "w-36 text-center font-mono text-[17px] tracking-[.12em]")}
          />
          <button type="submit" disabled={busy || code.replace(/\D/g, "").length !== 6} className={button.strong}>{busy ? "Letting it in…" : "Let it in"}</button>
          {done && <span role="status" className="inline-flex items-center gap-1.5 text-[13.5px] text-[var(--color-ok)]"><Check className="size-4" aria-hidden="true" /> It is in. Choose a film there.</span>}
        </form>
        {problem && <div className="mt-2"><Problem text={problem} /></div>}
      </li>
    </ol>
  );
}
