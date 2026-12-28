"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { AgentKey, AgentKind } from "@/agent/lib/gateway/keys";
import { PROGRAMS } from "@/agent/lib/gateway/programs";
import type { Access } from "@/agent/lib/gateway/types";
import { api, problemText } from "@/agent/components/shell/api";
import { button, field, Problem, Switch } from "@/agent/components/shell/panel-ui";
import { cn } from "@/agent/lib/utils";
import type { Made } from "./ComesIn";
import { Choice, Row } from "./Section";

export interface Project { id: string; name: string }
export interface Projects { list?: readonly Project[]; problem: string }
type RightsOf = Pick<AgentKey, "name" | "access" | "projects">;

/** The way in for one more: which program it is, then its name and rights, then its key. */
export function LetIn({ last, taken, projects, onMade }: {
  /** The one they were busy with before. It gets the focus back. */
  last: AgentKind | null;
  taken: readonly string[]; projects: Projects; onMade: (made: Made) => void;
}) {
  const [kind, setKind] = useState<AgentKind | null>(null);
  const [left, setLeft] = useState(last);
  if (!kind) {
    return (
      <Row title="Let another one in" line="Which one is it?">
        <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {PROGRAMS.map((program) => (
            <li key={program.kind}>
              <button
                type="button" autoFocus={program.kind === left} onClick={() => setKind(program.kind)}
                className="group flex h-full w-full items-center justify-between gap-2 rounded-xl border border-[var(--color-border-strong)] px-3.5 py-3 text-left text-[14px] font-medium leading-snug transition-colors hover:border-[var(--color-brand)] hover:bg-[var(--color-brand)]/8"
              >
                {program.name}
                <ChevronRight className="size-4 shrink-0 text-[var(--color-fg-subtle)] transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      </Row>
    );
  }
  const program = PROGRAMS.find((one) => one.kind === kind)!.name;
  return (
    <Row title={kind === "other" ? "Let another assistant in" : `Let ${program} in`}>
      <Rights
        start={{ name: kind === "other" || taken.includes(program) ? "" : program, access: "work", projects: "all" }}
        example={kind === "other" ? "The assistant on my phone" : `${program} on the laptop`}
        projects={projects} action="Make its key"
        onSubmit={async (rights) => onMade(await api<Made>("/api/agent/agents", { body: { kind, ...rights } }))}
        onCancel={() => { setLeft(kind); setKind(null); }}
      />
    </Row>
  );
}

const MAY: readonly { value: Access; title: string; line: string }[] = [
  { value: "work", title: "It may work", line: "It adds, changes and restarts apps, and uses what your kits bring: lights, films, papers. What is risky still needs your OK." },
  { value: "look", title: "It may only look", line: "It sees your apps, their addresses and their logs. With the kits it also sees your lights and films, and reads your papers. It can't change anything." },
];

/** Its name and what it may do: the same questions before its key is made and later. */
export function Rights({ start, example, projects, action, onSubmit, onCancel, children }: {
  start: RightsOf; example?: string; projects: Projects; action: string;
  onSubmit: (rights: RightsOf) => Promise<void>; onCancel: () => void; children?: React.ReactNode;
}) {
  const [name, setName] = useState(start.name);
  const [access, setAccess] = useState(start.access);
  const [chosen, setChosen] = useState(start.projects);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  useEffect(() => input.current?.focus({ preventScroll: true }), []);
  const all = chosen === "all";
  // One that was deleted since can't be seen here, so it can't stay chosen either.
  const valid = all || !projects.list ? chosen : chosen.filter((one) => projects.list!.some((project) => project.id === one));

  const submit = async () => {
    setBusy(true);
    setProblem("");
    try {
      await onSubmit({ name: name.trim(), access, projects: valid });
    } catch (error) {
      setProblem(problemText(error));
      setBusy(false);
    }
  };

  return (
    <form className="grid gap-5" onSubmit={(event) => { event.preventDefault(); if (!busy) void submit(); }}>
      <label className="grid gap-1.5 text-[13.5px] font-medium">
        What to call it
        <input ref={input} value={name} maxLength={60} required placeholder={example} autoComplete="off" onChange={(event) => setName(event.target.value)} className={cn(field, "max-w-sm font-normal")} aria-describedby={`${id}-name`} />
        <span id={`${id}-name`} className="text-[13px] font-normal leading-relaxed text-[var(--color-fg-muted)]">You read this name when it asks for your OK, and on everything it did.</span>
      </label>
      <div className="grid gap-2">
        <p className="text-[13.5px] font-medium" aria-hidden="true">What it may do</p>
        <Choice label="What it may do" name={`${id}-access`} value={access} options={MAY} disabled={busy} onChange={setAccess} />
      </div>
      <div>
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-[13.5px] font-medium">In all projects</p>
            <p className="mt-0.5 text-[13px] leading-relaxed text-[var(--color-fg-muted)]">{all ? "New ones as well." : "It sees only the projects you choose here. The others don't exist for it."}</p>
          </div>
          <Switch on={all} label="In all projects" disabled={busy} onChange={(on) => setChosen(on ? "all" : [])} />
        </div>
        {valid !== "all" && <Which chosen={valid} projects={projects} busy={busy} onChange={setChosen} />}
      </div>
      {children}
      <Problem text={problem} />
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy || !name.trim() || valid.length === 0} className={button.strong}>{busy ? "One moment…" : action}</button>
        <button type="button" disabled={busy} onClick={onCancel} className={button.quiet}>Cancel</button>
      </div>
    </form>
  );
}

function Which({ chosen, projects: { list, problem }, busy, onChange }: { chosen: readonly string[]; projects: Projects; busy: boolean; onChange: (projects: string[]) => void }) {
  if (!list) return problem ? <div className="mt-2"><Problem text={problem} /></div> : <p role="status" className="mt-2 text-[13.5px] text-[var(--color-fg-subtle)]">Looking for your projects…</p>;
  if (!list.length) return <p className="mt-2 text-[13.5px] text-[var(--color-fg-subtle)]">There are no projects yet.</p>;
  return (
    <ul className="mt-2 grid gap-1 sm:grid-cols-2">
      {list.map(({ id, name }) => (
        <li key={id}>
          <label className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-[14px] hover:bg-[var(--color-surface-hover)]">
            <input
              type="checkbox" disabled={busy} checked={chosen.includes(id)}
              onChange={(event) => onChange(event.target.checked ? [...chosen, id] : chosen.filter((one) => one !== id))}
              className="size-4 shrink-0 accent-[var(--color-brand-strong)]"
            />
            <span className="min-w-0 break-words">{name}</span>
          </label>
        </li>
      ))}
    </ul>
  );
}
