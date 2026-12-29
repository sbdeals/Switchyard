"use client";

import { useRef, useState } from "react";
import type { AssistantChoices } from "@/agent/lib/assistant/types";
import type { AgentKey, AgentKind, Agents } from "@/agent/lib/gateway/keys";
import { PROGRAMS, rightsText } from "@/agent/lib/gateway/programs";
import { api, problemText } from "@/agent/components/shell/api";
import { button, Problem, Sure, Waiting } from "@/agent/components/shell/panel-ui";
import { useLoad } from "@/agent/components/shell/use-load";
import { useMinute } from "@/agent/components/shell/use-minute";
import { ago } from "@/agent/components/shell/words";
import { cn } from "@/agent/lib/utils";
import { ComesIn, link, type Made } from "./ComesIn";
import { LetIn, Rights, type Project } from "./LetIn";
import { Section } from "./Section";

const PATH = "/api/agent/agents";
const pathOf = ({ id }: AgentKey) => `${PATH}/${encodeURIComponent(id)}`;

/** The other assistants that may work here: who, with which rights, when they were last here, and the way in for one more. */
export function AssistantsSection() {
  const { data, problem, setData, load } = useLoad<Agents>(PATH, { again: (event) => event.type === "settings" && event.area === "agents" });
  const { data: choices, problem: noProjects } = useLoad<AssistantChoices>("/api/agent/assistant/settings", { again: (event) => event.type === "apps" });
  const [made, setMade] = useState<Made | null>(null);
  const [changing, setChanging] = useState("");
  const [leaving, setLeaving] = useState("");
  const [busy, setBusy] = useState("");
  const [said, setSaid] = useState("");
  const [failed, setFailed] = useState("");
  const [last, setLast] = useState<AgentKind | null>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const now = useMinute();
  // The one that is being let in has its own card below, until that is closed.
  const others = data?.agents.filter(({ id }) => id !== made?.agent.id) ?? [];
  const projects = { list: choices?.projects, problem: noProjects };

  const start = (next: Made) => {
    setChanging("");
    setSaid("");
    // Its page waits for it right away, before the list has been loaded again.
    setData((current) => current && { ...current, agents: [next.agent, ...current.agents.filter(({ id, name }) => id !== next.agent.id && name !== next.agent.name)] });
    setMade(next);
    setLast(next.agent.kind);
  };
  /** For what one click does. The forms show their own problems. */
  const click = async (agent: AgentKey, work: () => Promise<void>) => {
    setBusy(agent.id);
    setFailed("");
    setSaid("");
    try {
      await work();
    } catch (error) {
      setFailed(problemText(error));
      void load();
    } finally {
      setBusy("");
    }
  };
  const newKey = (agent: AgentKey) => click(agent, async () => start(await api<Made>(pathOf(agent), { method: "POST" })));
  const closeForm = (agent: AgentKey) => {
    setChanging("");
    document.getElementById(`change-${agent.id}`)?.focus();
  };
  const takeBack = (agent: AgentKey) => click(agent, async () => {
    const { agents } = await api<Pick<Agents, "agents">>(pathOf(agent), { method: "DELETE" });
    setData((current) => current && { ...current, agents });
    setLeaving("");
    setSaid(`${agent.name} can't come in anymore.`);
    requestAnimationFrame(() => status.current?.focus({ preventScroll: true }));
  });

  return (
    <Section title="Other assistants" line="Claude Code, Codex and others can work here too. Each one gets a key of its own. What is risky needs your OK here, and everything they do is listed under Activity.">
      <Problem text={failed || problem} />
      <p ref={status} tabIndex={-1} role="status" className="px-1 text-[13.5px] text-[var(--color-fg-muted)] outline-none empty:hidden">{said}</p>
      {!data ? !problem && <Waiting lines={2} /> : (
        <>
          {others.length > 0 && (
            <ul className="grid gap-3">
              {others.map((agent) => (
                <li key={agent.id} className={cn("rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-3.5 transition-opacity sm:px-5", busy === agent.id && "opacity-60")}>
                  <div className="flex flex-wrap items-start gap-x-3.5 gap-y-3">
                    <Letter name={agent.name} here={agent.lastUsedAt !== null} />
                    <div className="min-w-0 flex-1 basis-52">
                      <p className="break-words text-[14.5px] font-medium">{agent.name}</p>
                      <p className="mt-0.5 break-words text-[13.5px] leading-relaxed text-[var(--color-fg-muted)]">{whatItIs(agent, projects.list)}</p>
                      <p className="text-[13px] leading-relaxed text-[var(--color-fg-subtle)]">
                        {agent.lastUsedAt === null ? "Hasn't come in yet" : now > 0 && `Last here ${ago(agent.lastUsedAt, now)}`}
                        {" · "}<span className="whitespace-nowrap">its key ends in <span className="font-mono text-[12px]">{agent.hint}</span></span>
                      </p>
                      {agent.lastUsedAt === null && <NewKey busy={busy !== ""} onClick={() => void newKey(agent)} />}
                    </div>
                    <div className="flex flex-wrap gap-1 pl-9 sm:pl-0">
                      <button id={`change-${agent.id}`} type="button" disabled={busy !== ""} aria-expanded={changing === agent.id} onClick={() => setChanging(changing === agent.id ? "" : agent.id)} className={button.quiet}>Change<span className="sr-only"> {agent.name}</span></button>
                      <button type="button" disabled={busy !== ""} aria-expanded={leaving === agent.id} onClick={() => setLeaving(agent.id)} className={cn(button.quiet, "hover:bg-[var(--color-danger-soft)] hover:text-[var(--color-danger)]")}>Take its key back<span className="sr-only">: {agent.name}</span></button>
                    </div>
                  </div>
                  {leaving === agent.id && (
                    <div className="mt-3">
                      <Sure
                        question={`${agent.name} can't come in anymore then, and has to be set up anew on its computer if you change your mind.`} yes="Take it back"
                        busy={busy !== ""} onYes={() => void takeBack(agent)} onNo={() => setLeaving("")}
                      />
                    </div>
                  )}
                  {changing === agent.id && (
                    <div className="mt-4 border-t border-[var(--color-rule)] pt-4">
                      <Rights
                        start={agent} projects={projects} action="Save"
                        onSubmit={async (rights) => {
                          const { agents } = await api<Pick<Agents, "agents">>(pathOf(agent), { method: "PATCH", body: rights });
                          setData((current) => current && { ...current, agents });
                          closeForm(agent);
                        }}
                        onCancel={() => closeForm(agent)}
                      >
                        <p className="text-[13px] leading-relaxed text-[var(--color-fg-muted)]">
                          Is it on a new computer, or is its key gone? <NewKey busy={busy !== ""} onClick={() => void newKey(agent)} />. The old key stops working then.
                        </p>
                      </Rights>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {made
            ? <ComesIn key={made.agent.id} made={made} all={data} onNewKey={() => void newKey(made.agent)} onClose={() => setMade(null)} />
            : <LetIn last={last} taken={data.agents.map(({ name }) => name)} projects={projects} onMade={start} />}
        </>
      )}
    </Section>
  );
}

/** "Claude Code, may work in all projects" */
function whatItIs(agent: AgentKey, projects?: readonly Project[]): string {
  const rights = rightsText(agent, projects);
  const program = PROGRAMS.find(({ kind }) => kind === agent.kind)!.name;
  return agent.kind === "other" || agent.name === program ? `${rights[0].toUpperCase()}${rights.slice(1)}` : `${program}, ${rights}`;
}

function NewKey({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  return <button type="button" disabled={busy} onClick={onClick} className={cn(link, "text-[13px]")}>Make a new key</button>;
}

/** The sign it has under Activity as well. */
function Letter({ name, here }: { name: string; here: boolean }) {
  return (
    <span aria-hidden="true" className={cn("mt-0.5 grid size-8 shrink-0 place-items-center rounded-full border-[1.5px] text-[13px] font-semibold", here ? "border-[var(--color-brand)] text-[var(--color-brand)]" : "border-dashed border-[var(--color-border-control)] text-[var(--color-fg-subtle)]")}>
      {[...name][0]?.toUpperCase()}
    </span>
  );
}
