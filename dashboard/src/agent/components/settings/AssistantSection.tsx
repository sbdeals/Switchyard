"use client";

import { useState } from "react";
import { Check } from "lucide-react";
import type { AssistantChoices } from "@/agent/lib/assistant/types";
import type { Care } from "@/agent/lib/core/types";
import { api, problemText } from "@/agent/components/shell/api";
import { useAssistant } from "@/agent/components/shell/assistant";
import { useJobs } from "@/agent/components/shell/jobs";
import { button, field, Problem, Switch, Waiting } from "@/agent/components/shell/panel-ui";
import { useLoad } from "@/agent/components/shell/use-load";
import { useMinute } from "@/agent/components/shell/use-minute";
import { cn } from "@/agent/lib/utils";
import { Folders } from "@/agent/components/talk/Folders";
import { RemoveAssistant } from "./RemoveAssistant";
import { Choice, Row, Section } from "./Section";

const PATH = "/api/agent/assistant/settings";
const HOUR_MS = 3_600_000;
type Settings = AssistantChoices["settings"];

const CARES: readonly { value: Care; title: string; line: string }[] = [
  { value: "everything", title: "Before every change", line: "It looks around by itself, and asks for the rest." },
  { value: "risky", title: "Before anything risky", line: "Deleting or stopping an app, losing something that it saved, replacing its password, opening something to the internet or for itself, letting an app reach outside its box, taking a wall down, putting saved data back, moving your files, commands inside an app, a job for Claude Code or Codex, the garage and doors, a new television. Everyday things it just does, like adding an app at home." },
  { value: "final", title: "Only before what can't be undone", line: "The same, but it stops apps, takes walls down, moves your files and hands out such jobs without asking. For people who know it well." },
];

export function AssistantSection() {
  const { info, reload } = useAssistant();
  const { data, problem, setData, load } = useLoad<AssistantChoices>(PATH, { again: (event) => event.type === "settings" && event.area === "assistant" });
  const [failed, setFailed] = useState("");
  const [busy, setBusy] = useState(false);
  const [removal] = useJobs("assistant");
  const now = useMinute();
  const name = data?.settings.name ?? info?.name ?? "Your assistant";

  const change = async (wanted: Partial<Settings>, atOnce = true): Promise<boolean> => {
    setFailed("");
    setBusy(true);
    const before = data;
    // A switch moves at once. If it doesn't work out, it moves back.
    if (data && atOnce) setData({ ...data, settings: { ...data.settings, ...wanted } });
    try {
      setData(await api<AssistantChoices>(PATH, { body: wanted }));
      void reload();
      return true;
    } catch (error) {
      if (before) setData(before);
      setFailed(problemText(error));
      void load();
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title={name} line="Who it is, and what it may do without asking you.">
      <Problem text={failed || problem || (info?.presence === "problem" ? info.note : "")} />
      {!data ? !problem && <Waiting lines={4} /> : (
        <fieldset disabled={removal?.state === "running"} className="contents">
          {removal?.state === "done" && !data.there && removal.finishedAt! > now - HOUR_MS && (
            <p role="status" className="flex items-center gap-2 px-1 text-[13.5px]"><Check className="size-4 shrink-0 text-[var(--color-ok)]" aria-hidden="true" />{removal.note}.</p>
          )}
          <Row
            title={data.settings.on ? "Awake" : data.there ? "Asleep" : "Not here yet"}
            line={data.settings.on ? "It answers, does its planned tasks and looks after your apps."
              : data.there ? "It costs nothing while it sleeps. Its memory and its files stay." : "Switch it on, and it first fetches its programs. That can take a few minutes."}
            action={<Switch on={data.settings.on} label={`${name} is awake`} disabled={busy} onChange={(on) => void change({ on })} />}
          />
          <Names key={`${data.settings.name}|${data.settings.ownerName}`} settings={data.settings} busy={busy} onSave={(names) => change(names, false)} />
          <Row title="When it asks you first" line="It always shows what exactly would happen. Nothing happens until you say OK. Other assistants follow the same rule.">
            <Choice label="When it asks you first" name="care" value={data.settings.care} options={CARES} disabled={busy} onChange={(care) => void change({ care })} />
          </Row>
          <Projects {...data} busy={busy} onChange={(projects) => void change({ projects })} />
          <Row
            title="Looks into problems by itself"
            line="When an app breaks, it finds out why, mends it if that is safe, and tells you. It asks you first as you chose above."
            action={<Switch on={data.settings.watch} label="Look into problems by itself" disabled={busy} onChange={(watch) => void change({ watch })} />}
          />
          <Row
            title="May use the internet"
            line={data.settings.internet ? "It can look things up and fetch programs for its own computer. Your home network stays closed to it." : "Its own computer has no way out. It asks you if it needs one."}
            action={<Switch on={data.settings.internet} label="May use the internet" disabled={busy} onChange={(internet) => void change({ internet })} />}
          />
          <Row title="Folders it may look into" line="It sees none of your files until you open a folder for it. Every file it reads is written down: under Activity, turn on “Show what they looked at”.">
            <Folders />
          </Row>
          <Clock timezone={data.settings.timezone} busy={busy} onChange={(timezone) => void change({ timezone })} />
          {data.there && <RemoveAssistant choices={data} job={removal} />}
        </fieldset>
      )}
    </Section>
  );
}

function Names({ settings, busy, onSave }: { settings: Settings; busy: boolean; onSave: (change: Partial<Settings>) => Promise<boolean> }) {
  const [name, setName] = useState(settings.name);
  const [ownerName, setOwnerName] = useState(settings.ownerName);
  const changed = name.trim() !== settings.name || ownerName.trim() !== settings.ownerName;
  return (
    <Row title="Names">
      <form className="grid gap-3 sm:grid-cols-2" onSubmit={(event) => { event.preventDefault(); if (changed && name.trim()) void onSave({ name: name.trim(), ownerName: ownerName.trim() }); }}>
        <label className="grid gap-1.5 text-[13px] text-[var(--color-fg-muted)]">
          Its name
          <input value={name} maxLength={24} required readOnly={busy} onChange={(event) => setName(event.target.value)} className={cn(field, "text-[var(--color-fg)]")} />
        </label>
        <label className="grid gap-1.5 text-[13px] text-[var(--color-fg-muted)]">
          What it calls you
          <input value={ownerName} maxLength={40} placeholder="Your first name" readOnly={busy} onChange={(event) => setOwnerName(event.target.value)} className={cn(field, "text-[var(--color-fg)]")} />
        </label>
        {changed && <div className="sm:col-span-2"><button type="submit" disabled={busy || !name.trim()} className={button.strong}>Save</button></div>}
      </form>
    </Row>
  );
}

function Projects({ settings, projects, busy, onChange }: AssistantChoices & { busy: boolean; onChange: (projects: Settings["projects"]) => void }) {
  const { projects: chosen } = settings;
  const all = chosen === "all";
  return (
    <Row
      title="May work in all projects"
      line={all ? "New ones as well." : "It sees only the projects you choose here. The others don't exist for it."}
      action={<Switch on={all} label="May work in all projects" disabled={busy} onChange={(on) => onChange(on ? "all" : projects.map(({ id }) => id))} />}
    >
      {!all && (
        <ul className="grid gap-1">
          {projects.map(({ id, name }) => (
            <li key={id}>
              <label className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-[14px] hover:bg-[var(--color-surface-hover)]">
                <input
                  type="checkbox"
                  aria-disabled={busy || undefined}
                  checked={chosen.includes(id)}
                  onChange={(event) => { if (!busy) onChange(event.target.checked ? [...chosen, id] : chosen.filter((one) => one !== id)); }}
                  className="size-4 accent-[var(--color-brand-strong)]"
                />
                {name}
              </label>
            </li>
          ))}
          {projects.length === 0 && <li className="px-2 text-[13.5px] text-[var(--color-fg-subtle)]">There are no projects yet.</li>}
        </ul>
      )}
    </Row>
  );
}

function Clock({ timezone, busy, onChange }: { timezone: string; busy: boolean; onChange: (timezone: string) => void }) {
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zones = [...new Set([timezone, here, ...Intl.supportedValuesOf("timeZone")].filter(Boolean))];
  return (
    <Row
      title="Its clock"
      line="“Every morning at eight” means eight o'clock here."
      action={timezone !== here && <button type="button" disabled={busy} onClick={() => onChange(here)} className={button.plain}>Use {place(here)}</button>}
    >
      <select aria-label="Its clock" value={timezone} aria-disabled={busy || undefined} onChange={(event) => { if (!busy) onChange(event.target.value); }} className={cn(field, "max-w-sm")}>
        {!timezone && <option value="">The clock of this computer</option>}
        {zones.map((zone) => <option key={zone} value={zone}>{zone.replaceAll("_", " ")}</option>)}
      </select>
    </Row>
  );
}

/** "Europe/Berlin" is Berlin to a person. */
const place = (zone: string) => zone.split("/").at(-1)!.replaceAll("_", " ");
