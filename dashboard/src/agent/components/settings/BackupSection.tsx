"use client";

import { useEffect, useState } from "react";
import { HardDrive, ShieldAlert, ShieldCheck, ShieldQuestion } from "lucide-react";
import type { BackupsAnswer, CopyView, Unfinished } from "@/agent/lib/backup/types";
import type { Job } from "@/agent/lib/core/types";
import { api, problemText } from "@/agent/components/shell/api";
import { JobLine, useJobs } from "@/agent/components/shell/jobs";
import { button, field, Problem, Switch, Waiting } from "@/agent/components/shell/panel-ui";
import { useLoad } from "@/agent/components/shell/use-load";
import { useMinute } from "@/agent/components/shell/use-minute";
import { bytes, clock, nextTimeText } from "@/agent/components/shell/words";
import { cn } from "@/agent/lib/utils";
import { AHEAD, andList, copyReason, copyTime, testedWhat, testText } from "./backup-words";
import { PutBack } from "./PutBack";
import { Row, Section } from "./Section";

const PATH = "/api/agent/backups";
const FIRST = 4;
const HOUR_MS = 3_600_000;
type Change = Partial<BackupsAnswer["settings"]> & { timezone?: string };
type GoOn = { everything: true; goOn: true };

export function BackupSection() {
  const { data, problem, setData, load } = useLoad<BackupsAnswer>(PATH, { again: (event) => event.type === "settings" && event.area === "backup" });
  const jobs = useJobs("backup", "restore");
  const now = useMinute();
  const [failed, setFailed] = useState({ text: "", folder: false });
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<CopyView | null>(null);
  const atWork = jobs.filter(({ state }) => state === "running");
  const running = atWork.length > 0;
  const away = useReturn(atWork.some(({ kind, subject }) => kind === "restore" && subject === "everything"));

  const ask = async (path: string, method: "POST" | "PATCH", body?: Change | GoOn): Promise<boolean> => {
    setFailed({ text: "", folder: false });
    setBusy(true);
    try {
      const answer = await api<BackupsAnswer | { job: Job }>(path, { method, body });
      if ("copies" in answer) setData(answer);
      return true;
    } catch (error) {
      setFailed({ text: problemText(error), folder: body !== undefined && "folder" in body });
      void load();
      return false;
    } finally {
      setBusy(false);
    }
  };
  const change = (wanted: Change) => ask(PATH, "PATCH", wanted);

  // Nobody chose a clock yet: the one in front of the owner is meant.
  const clockless = data?.zoneChosen === false;
  useEffect(() => {
    if (clockless) api<BackupsAnswer>(PATH, { method: "PATCH", body: { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone } }).then(setData, () => {});
  }, [clockless, setData]);

  if (!data) return <Frame>{problem ? <Problem text={problem} /> : <Waiting lines={4} />}</Frame>;
  const { settings, zone, next, place, copies, unkept, unfinished, failed: last } = data;
  const newest = copies.find(({ only, ahead }) => !only.length && !ahead);
  // How something ended is news for an hour. What came of the last copy is said with the copy, or with its time if there is none,
  // and what is still missing when everything was put back has a card of its own.
  const news = jobs.filter(({ kind, subject, state, finishedAt }) => state === "running"
    || (finishedAt! > now - HOUR_MS && (kind === "restore" ? state !== "stopped" && !(unfinished && subject === "everything") : state === "failed" && subject !== "everything")));
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const { outside = [], tooBig = [] } = newest ?? {};

  return (
    <Frame>
      <Problem text={(!failed.folder && failed.text) || problem} />
      {unfinished && !running && (
        <Rest rest={unfinished} when={(at) => copyTime(at, now, zone)} busy={busy} onGoOn={() => void ask(`${PATH}/${encodeURIComponent(unfinished.copy)}/restore`, "POST", { everything: true, goOn: true })} />
      )}
      <Row
        title={<span className="display block text-xl leading-snug">{newest ? `Last copy ${copyTime(newest.startedAt, now, zone)}` : copies.some(({ ahead }) => ahead) ? "Nobody knows how old your copies are" : "There is no copy yet"}</span>}
        line={newest ? <Tested copy={newest} now={now} detailed /> : copies.some(({ ahead }) => ahead) ? "Their dates are still to come, because the clock of this computer was wrong. Make one now." : "Without one, what your apps have saved is gone when something goes wrong."}
        action={<button type="button" disabled={busy || running} onClick={() => void ask(PATH, "POST")} className={cn(newest ? button.plain : button.strong, "whitespace-nowrap")}>Make a copy now</button>}
      >
        {(news.length > 0 || last || away) && (
          <div className="grid gap-3">
            {away
              ? <p role="status" className="text-[13.5px] text-[var(--color-fg-muted)]">Switchyard itself is starting again now. This page comes back by itself.</p>
              : news.map((job) => job.kind === "restore" && job.state === "done"
                ? <p key={job.id} role="status" className="flex items-center gap-2 text-[13.5px]"><ShieldCheck className="size-4 text-[var(--color-ok)]" aria-hidden="true" />{job.note}.</p>
                // In the middle of putting everything back nothing would work.
                : <JobLine key={job.id} job={job} stoppable={!(job.kind === "restore" && job.subject === "everything")} />)}
            {last && !running && <Problem text={`The try from ${copyTime(last.at, now, zone)} didn't work. ${last.why}`} />}
          </div>
        )}
      </Row>

      <Row
        title="Every night"
        line={settings.on
          ? `The next copy is ${atWork.some(({ kind, subject }) => kind === "backup" && subject === "everything") ? "being made right now" : `made ${next === null || next <= now + 60_000 ? "in a moment" : nextTimeText(next, now, zone)}`}. If this computer is off at its time, it is made as soon as it is on again.`
          : "Nothing is copied by itself. If something breaks, everything since your last copy is gone."}
        action={<Switch on={settings.on} label="Make a copy every night" disabled={busy} onChange={(on) => void change({ on })} />}
      >
        {settings.on && (
          <div className="flex flex-wrap items-center gap-x-5 gap-y-3 text-[13.5px] text-[var(--color-fg-muted)]">
            <label className="flex items-center gap-2">
              At
              {/* The hour is meant on the clock in front of whoever chooses it. */}
              <select value={settings.hour} aria-disabled={busy || undefined} onChange={(event) => { if (!busy) void change({ hour: Number(event.target.value), timezone: here }); }} className={cn(field, "w-auto text-[var(--color-fg)]")}>
                {Array.from({ length: 24 }, (_, hour) => <option key={hour} value={hour}>{clock(`${hour}:00`)}</option>)}
              </select>
            </label>
            <label className="flex items-center gap-2">
              Keep the last
              <select value={settings.keep} aria-disabled={busy || undefined} onChange={(event) => { if (!busy) void change({ keep: Number(event.target.value) }); }} className={cn(field, "w-auto text-[var(--color-fg)]")}>
                {[...new Set([2, 3, 5, 7, 14, 30, settings.keep])].sort((a, b) => a - b).map((keep) => <option key={keep} value={keep}>{keep}</option>)}
              </select>
              copies
            </label>
            {zone !== here && (
              <span className="flex items-center gap-2.5">on the clock of {city(zone)}<button type="button" disabled={busy} onClick={() => void change({ timezone: here })} className={button.plain}>Use {city(here)}</button></span>
            )}
          </div>
        )}
      </Row>

      <Place key={settings.folder} place={place} copies={newest ? { each: newest.bytes, keep: settings.keep } : null} busy={busy || running} problem={failed.folder ? failed.text : ""} onChange={(folder) => change({ folder })} />

      {copies.length > 0 && <Copies copies={copies} now={now} zone={zone} busy={busy || running} onOpen={setOpen} onTest={(id) => void ask(`${PATH}/${encodeURIComponent(id)}/test`, "POST")} />}
      {newest && unkept.length > 0 && (
        <p className="px-1 text-[13px] leading-relaxed text-[var(--color-fg-muted)]">
          The last copy doesn&apos;t have what these apps had saved outside of their storage: {andList(unkept.map(({ name, where }) => `${name} (${where})`))}. They can also
          lose it when they stop or get a new version. To keep it, give them storage for it, under Volumes &amp; mounts on their pages or in their Compose file.
        </p>
      )}
      {outside.length > 0 && (
        <p className="px-1 text-[13px] leading-relaxed text-[var(--color-fg-muted)]">
          Folders of your own and films aren&apos;t in the copies. Keep a second one of these yourself: {andList(outside.map(({ app, folder }) => `${folder} (${app})`))}.
        </p>
      )}
      {tooBig.length > 0 && (
        <p className="px-1 text-[13px] leading-relaxed text-[var(--color-fg-muted)]">
          Some programs here run next to Switchyard, not in it. What they have saved is only copied while it is small. Not in the copies: {andList(tooBig)}.
        </p>
      )}
      {open && <PutBack copy={open} when={copyTime(open.startedAt, now, zone)} onClose={() => setOpen(null)} />}
    </Frame>
  );
}

function Frame({ children }: { children: React.ReactNode }) {
  return <Section title="Backups" line="A copy of all apps with what they have saved, and of Switchyard itself. Each one is opened to see whether it really works.">{children}</Section>;
}

/** Everything was being put back, and that was cut off. */
function Rest({ rest: { why, back, missing, at, before }, when, busy, onGoOn }: { rest: Unfinished; when: (at: number) => string; busy: boolean; onGoOn: () => void }) {
  return (
    <Row
      className="border-[var(--color-danger)]/45 bg-[var(--color-danger-soft)]"
      title={<span className="display block text-xl leading-snug">Putting everything back isn&apos;t finished</span>}
      line={(
        <>
          {why}
          {missing.length > 0 && <span className="mt-1 block text-[var(--color-fg)]">Not back yet: {andList(missing)}.</span>}
          {back.length > 0 && <span className="block">Back: {andList(back)}.</span>}
        </>
      )}
      action={at !== null && <button type="button" disabled={busy} onClick={onGoOn} className={button.strong}>Go on</button>}
    >
      <p className="text-[13px] leading-relaxed text-[var(--color-fg-muted)]">
        {at === null ? "The copy it came from isn't there anymore. Put everything back from another one, below."
          : `That puts back what is still missing, from the copy of ${when(at)}. What is back already stays as it is.`}
        {before !== null && ` How everything was before is kept as well, in the copy of ${when(before)}.`}
      </p>
    </Row>
  );
}

/** "Europe/Berlin" is Berlin to a person. */
const city = (zone: string) => zone.split("/").at(-1)!.replaceAll("_", " ");

function Tested({ copy, now, detailed }: { copy: CopyView; now: number; detailed?: boolean }) {
  const { good, text } = testText(copy.test, now);
  const Icon = good === true ? ShieldCheck : good === false ? ShieldAlert : ShieldQuestion;
  return (
    <>
      <span className={cn("flex items-start gap-1.5", good === false && "text-[var(--color-danger)]")}>
        <Icon aria-hidden="true" className={cn("mt-[3px] size-4 shrink-0", good === true ? "text-[var(--color-ok)]" : good === null && "text-[var(--color-fg-subtle)]")} />
        <span>{text}{!detailed && <span className="whitespace-nowrap text-[var(--color-fg-muted)]"> · {bytes(copy.bytes)}</span>}</span>
      </span>
      {detailed && <span className="block pl-[22px] text-[var(--color-fg-subtle)]">{[bytes(copy.bytes), good && copy.test && testedWhat(copy.test, copy.whole)].filter(Boolean).join(", ")}</span>}
      {copy.missing.length > 0 && <span className="block pl-[22px] text-[var(--color-danger)]">Not in it, because it couldn&apos;t be copied: {andList(copy.missing)}</span>}
    </>
  );
}

function Place({ place, copies, busy, problem, onChange }: { place: BackupsAnswer["place"]; copies: { each: number; keep: number } | null; busy: boolean; problem: string; onChange: (folder: string) => Promise<boolean> }) {
  const [changing, setChanging] = useState(false);
  const [folder, setFolder] = useState(place.chosen ? place.shown : "");
  const { disk, hidden, free } = place;
  return (
    <Row
      title="Where they are"
      line={(
        <>
          <span className={cn("block text-[var(--color-fg)]", !hidden && "break-all font-mono text-[12.5px]")}>{hidden ? "On this computer, where Switchyard keeps its own things" : place.shown}</span>
          {[free !== null && `${bytes(free)} free`, copies && `${copies.keep} copies like the last one take ${bytes(copies.each * copies.keep)}`].filter(Boolean).join(" · ")}
        </>
      )}
      action={!changing && <button type="button" disabled={busy} onClick={() => setChanging(true)} className={button.plain}>Change</button>}
    >
      <div className="grid gap-3">
        {disk !== "other" && (
          <p className="flex items-start gap-2 text-[13.5px] leading-relaxed">
            <HardDrive className="mt-[3px] size-4 shrink-0 text-[var(--color-fg-muted)]" aria-hidden="true" />
            {disk === "same"
              ? "This is the disk everything else is on. If it dies, the copies are gone, too. A folder on another disk is better, such as one you plug in."
              : "Switchyard can't tell whether this is the disk everything else is on. If it is, the copies are gone, too, when it dies. Best is a folder on a disk you plug in."}
          </p>
        )}
        {changing && (
          <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); void onChange(folder).then((worked) => { if (worked) setChanging(false); }); }}>
            <label className="grid gap-1.5 text-[13px] text-[var(--color-fg-muted)]">
              Folder on the computer Switchyard runs on
              <input
                value={folder} autoFocus onChange={(event) => setFolder(event.target.value)} spellCheck={false} autoComplete="off" autoCapitalize="off" placeholder="/mnt/disk/copies, /Volumes/Disk/Copies or D:\Copies"
                className={cn(field, "font-mono text-[13px] text-[var(--color-fg)]")}
              />
            </label>
            <Problem text={problem} />
            <p className="text-[13px] leading-relaxed text-[var(--color-fg-muted)]">The folder has to be there already. Copies you have now stay where they are.</p>
            <div className="flex flex-wrap gap-2">
              <button type="submit" disabled={busy || !folder.trim()} className={button.strong}>{busy ? "Trying it…" : "Use this folder"}</button>
              {place.chosen && <button type="button" disabled={busy} onClick={() => void onChange("")} className={button.plain}>Use the usual place</button>}
              <button type="button" disabled={busy} onClick={() => setChanging(false)} className={button.quiet}>Cancel</button>
            </div>
          </form>
        )}
        <p className="text-[13px] leading-relaxed text-[var(--color-fg-muted)]">
          Your passwords are in there, too, so keep the folder to yourself. If this computer is ever gone: every copy has a README.txt, which says how to put everything back on another one.
        </p>
      </div>
    </Row>
  );
}

function Copies({ copies, now, zone, busy, onOpen, onTest }: { copies: CopyView[]; now: number; zone: string; busy: boolean; onOpen: (copy: CopyView) => void; onTest: (id: string) => void }) {
  const [all, setAll] = useState(false);
  return (
    <Row title="Put something back" line="One app, or everything. You see what that does before anything happens, and a copy of how it is now is made first.">
      <ul className="-mx-4 border-t border-[var(--color-rule)] sm:-mx-5">
        {(all ? copies : copies.slice(0, FIRST)).map((copy) => {
          const when = copyTime(copy.startedAt, now, zone);
          return (
            <li key={copy.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-[var(--color-rule)] px-4 py-3 last:border-b-0 sm:px-5">
              <div className="min-w-0 flex-1 basis-60 text-[13px] text-[var(--color-fg-muted)]">
                <p className="text-[14px] text-[var(--color-fg)] first-letter:uppercase">{when}{copyReason(copy) && <span className="text-[13px] text-[var(--color-fg-muted)]">, {copyReason(copy)}</span>}</p>
                {copy.ahead && <p>{AHEAD}</p>}
                <Tested copy={copy} now={now} />
              </div>
              <div className="flex gap-1.5">
                {copy.test?.state !== "ok" && <button type="button" disabled={busy} onClick={() => onTest(copy.id)} className={button.quiet}>Test it<span className="sr-only">: the copy from {when}</span></button>}
                <button type="button" disabled={busy} onClick={() => onOpen(copy)} className={button.plain}>Put it back<span className="sr-only">: the copy from {when}</span></button>
              </div>
            </li>
          );
        })}
      </ul>
      {copies.length > FIRST && <button type="button" onClick={() => setAll(!all)} aria-expanded={all} className={cn(button.quiet, "-mb-1 -ml-2.5")}>{all ? "Show fewer" : `Show all ${copies.length}`}</button>}
    </Row>
  );
}

/** Putting everything back ends with a new Switchyard. Then this page has to be loaded again, which it does by itself. */
function useReturn(active: boolean): boolean {
  const [away, setAway] = useState(false);
  const watching = active || away;
  useEffect(() => {
    if (!watching) return;
    let gone = false;
    const timer = window.setInterval(() => {
      void fetch("/api/health", { cache: "no-store" }).then(({ ok }) => ok, () => false).then((here) => {
        if (!here) { gone = true; setAway(true); } else if (gone) window.location.reload();
      });
    }, 2000);
    return () => window.clearInterval(timer);
  }, [watching]);
  return away;
}
