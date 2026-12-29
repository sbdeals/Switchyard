"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, Lock, LockOpen } from "lucide-react";
import { api, problemText } from "@/agent/components/shell/api";
import { JobLine, useJobs } from "@/agent/components/shell/jobs";
import { button, Problem, Switch, Waiting } from "@/agent/components/shell/panel-ui";
import { useLoad } from "@/agent/components/shell/use-load";
import type { Job } from "@/agent/lib/core/types";
import type { ProjectWall } from "@/agent/lib/walls/types";
import { isClosed, moving, notesOn, stateWords } from "@/agent/lib/walls/words";
import { cn } from "@/agent/lib/utils";
import { Row, Section } from "./Section";

const PATH = "/api/agent/walls";
/** `at` is when somebody began to look. */
interface Walls { at: number; newProjects: boolean; canMove: boolean; projects: ProjectWall[] }
interface Plan { walled: boolean; lines: string[]; loses: Record<string, string>; time: string }

/** Which projects keep to themselves, and the way to change it. */
export function WallsSection() {
  const { data, problem, load, setData } = useLoad<Walls>(PATH, {
    again: (event) => event.type === "apps" || (event.type === "settings" && event.area === "walls") || (event.type === "job" && event.job.kind === "walls" && event.job.state !== "running"),
  });
  const jobs = useJobs("walls");
  const [failed, setFailed] = useState("");
  const lastJob = (id: string) => jobs.filter(({ subject }) => subject === id).sort((a, b) => b.startedAt - a.startedAt)[0];

  const choose = async (newProjects: boolean) => {
    setFailed("");
    // The switch moves at once. If it doesn't work out, it moves back.
    setData((now) => now && { ...now, newProjects });
    try {
      await api(PATH, { method: "PATCH", body: { newProjects } });
    } catch (error) {
      setFailed(problemText(error));
      void load();
    }
  };
  return (
    <Section title="Walls" line="A wall keeps a project to itself: its apps reach each other, and nothing in your other projects reaches them. Their pages stay open to visitors.">
      <Problem text={failed || problem} />
      {!data ? !problem && <Waiting lines={3} /> : (
        <>
          <Row
            title="Require a wall for new projects"
            line={data.newProjects ? (data.canMove ? "New projects start behind a wall. Existing projects stay as they are." : "New projects that need a wall can't start until you update Dokploy or turn this off.") : "New projects start open to the others."}
            action={<Switch on={data.newProjects} label="Require a wall for new projects" onChange={(on) => void choose(on)} />}
          >
            {!data.canMove && <p className="text-sm text-[var(--color-fg-muted)]">You can see current network access below. Update Dokploy to add or remove walls.</p>}
          </Row>
          {data.projects.length > 0 && (
            <ul className="grid gap-3">
              {data.projects.map((wall) => <li key={wall.id}><ProjectLine wall={wall} job={lastJob(wall.id)} at={data.at} canMove={data.canMove} /></li>)}
            </ul>
          )}
        </>
      )}
    </Section>
  );
}

export function ProjectLine({ wall, job, at, canMove = true }: { wall: ProjectWall; job?: Job; at: number; canMove?: boolean }) {
  const [plan, setPlan] = useState<Plan | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState("");
  const buttons = useRef<HTMLDivElement>(null);
  const { state, name, apps, joins } = wall;
  // Until the list is newer than the end of the move, it shows how it was before.
  const runs = job?.state === "running" || (job?.finishedAt ?? 0) > at;
  // It got there in another way since then, so what went wrong is over.
  const isOver = job?.state === "failed" && ((state === "walled" && job.title === moving(name, true)) || (state === "open" && job.title === moving(name, false)));
  const choices = state === "partly" ? [{ walled: true, text: "Finish the wall" }, { walled: false, text: "Take it down" }]
    : state === "walled" || (state === "empty" && joins) ? [{ walled: false, text: "Take the wall down" }]
    : [{ walled: true, text: "Put a wall around it" }];

  const attempt = async (work: () => Promise<Plan | null>) => {
    setBusy(true);
    setFailed("");
    try {
      setPlan(await work());
    } catch (error) {
      setFailed(problemText(error));
    } finally {
      setBusy(false);
    }
  };
  const look = async (walled: boolean): Promise<Plan> => ({ ...await api<Omit<Plan, "walled">>(`${PATH}/${encodeURIComponent(wall.id)}?walled=${walled}`), walled });
  const go = ({ walled, loses }: Plan) => attempt(async () => {
    // The question can stand open for a while, and the apps go on saving. If another one loses something now, it asks again.
    const now = await look(walled);
    if (Object.keys(now.loses).some((app) => !Object.hasOwn(loses, app))) return now;
    await api(PATH, { method: "POST", body: { project: wall.id, walled } });
    return null;
  });

  return (
    <div className="rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-3.5 sm:px-5">
      <div className="flex flex-wrap items-start gap-x-3.5 gap-y-3">
        <Sign wall={wall} />
        <div className="min-w-0 flex-1 basis-52">
          <p className="break-words text-[14.5px] font-medium">{name}</p>
          <p className="mt-0.5 text-[13.5px] leading-relaxed text-[var(--color-fg-muted)]">
            {apps > 0 && `${apps} ${apps === 1 ? "app" : "apps"}, `}{stateWords(wall)}
          </p>
          {notesOn(wall).map((note) => <p key={note} className="mt-1 break-words text-[13px] leading-relaxed text-[var(--color-fg-muted)]">{note}</p>)}
        </div>
        {canMove && !runs && !plan && (
          <div ref={buttons} className="flex flex-wrap gap-1.5 pl-[2.875rem] sm:pl-0">
            {choices.map(({ walled, text }) => (
              <button key={text} type="button" aria-label={`${text}: ${name}`} disabled={busy} onClick={() => void attempt(() => look(walled))} className={walled ? button.plain : cn(button.quiet, "first:-ml-2.5 sm:first:ml-0 sm:-mr-2.5")}>{text}</button>
            ))}
          </div>
        )}
      </div>
      {canMove && plan && !runs && <Question name={name} plan={plan} busy={busy} onYes={() => void go(plan)} onNo={() => { setPlan(null); requestAnimationFrame(() => buttons.current?.querySelector("button")?.focus()); }} />}
      <div className="mt-3.5 empty:hidden">{failed ? <Problem text={failed} /> : runs ? <JobLine job={{ ...job!, state: "running" }} stoppable={job?.state === "running"} /> : !isOver && !plan && <JobLine job={job} />}</div>
      <p role="status" className="sr-only">{job?.state === "done" ? job.note : ""}</p>
    </div>
  );
}

/** The frame is the wall: closed around a closed lock, or with gaps all around. */
function Sign({ wall }: { wall: ProjectWall }) {
  const closed = isClosed(wall), Icon = closed ? Lock : LockOpen;
  return (
    <span aria-hidden="true" className={cn(
      "mt-0.5 grid size-8 shrink-0 place-items-center rounded-[9px] border-[1.5px]",
      closed ? "border-[var(--color-brand)] text-[var(--color-brand)]"
        : wall.state === "partly" || wall.gaps.length ? "border-dashed border-[var(--color-warn)] text-[var(--color-warn)]"
          : "border-dashed border-[var(--color-border-control)] text-[var(--color-fg-subtle)]",
    )}>
      <Icon className="size-[15px]" />
    </span>
  );
}

/** What it would change, before it does. */
function Question({ name, plan, busy, onYes, onNo }: { name: string; plan: Plan; busy: boolean; onYes: () => void; onNo: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.focus(), []);
  return (
    <div ref={box} tabIndex={-1} role="group" aria-label={plan.walled ? `Put a wall around ${name}` : `Take the wall around ${name} down`} className="mt-3.5 border-t border-[var(--color-rule)] pt-3.5 outline-none">
      <ul aria-live="polite" className="grid gap-1.5 text-[13.5px] leading-relaxed text-[var(--color-fg-muted)]">
        {plan.lines.map((line) => <li key={line} className="break-words">{line}</li>)}
        {Object.entries(plan.loses).map(([app, line]) => <li key={app} className="break-words text-[var(--color-danger)]">{line}</li>)}
        {Object.keys(plan.loses).length > 0 && <li>Nobody can bring that back. To keep it, choose Not now and give the app storage first.</li>}
        <li className="text-[var(--color-fg)]">{plan.time}</li>
      </ul>
      <div className="mt-3.5 flex flex-wrap gap-1.5">
        <button type="button" disabled={busy} onClick={onYes} className={plan.walled ? button.strong : button.plain}>
          {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}{plan.walled ? "Put the wall up" : "Take the wall down"}
        </button>
        <button type="button" disabled={busy} onClick={onNo} className={button.quiet}>Not now</button>
      </div>
    </div>
  );
}
