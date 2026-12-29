"use client";

import { useState } from "react";
import { Hammer } from "lucide-react";
import type { CoderInfo, CodersInfo } from "@/agent/lib/assistant/types";
import type { Job } from "@/agent/lib/core/types";
import { api, problemText } from "@/agent/components/shell/api";
import { JobLine, useJobs } from "@/agent/components/shell/jobs";
import { button, Group, Problem } from "@/agent/components/shell/panel-ui";
import { useLoad } from "@/agent/components/shell/use-load";
import { TerminalRoom } from "@/agent/components/terminal/TerminalRoom";

const PATH = "/api/agent/assistant/coders";
const ACCOUNT: Record<CoderInfo["id"], string> = { claude: "your Claude plan or an Anthropic account", codex: "your ChatGPT plan" };

function stateOf({ version, asleep, account, with: thinks, maker, size, id }: CoderInfo, resting: boolean): string {
  if (asleep) return "It’s there, but the computer is off.";
  if (!version) return `By ${maker}. About ${size} to download.`;
  if (resting) return `Version ${version}. It rests while private mode is on.`;
  if (thinks === "account") return `Version ${version}, signed in: ${account}.`;
  if (thinks === "brain") return `Version ${version}. It thinks with the brain you chose.`;
  return `Version ${version}. It still needs ${ACCOUNT[id]}.`;
}

/** Claude Code and Codex, which take the bigger programming jobs: get one, sign in, look over its shoulder. */
export function Coders({ name, on }: { name: string; on: boolean }) {
  const { data, problem, loading, load, setData } = useLoad<CodersInfo>(PATH, {
    again: (event) => (event.type === "settings" && (event.area === "assistant" || event.area === "brain")) || (event.type === "job" && event.job.state !== "running" && (event.job.kind === "coder" || event.job.kind === "coding")),
  });
  const jobs = useJobs("coder", "coding");
  const [open, setOpen] = useState<{ coder: CoderInfo; signIn: boolean } | null>(null);
  const [failed, setFailed] = useState("");
  const [busy, setBusy] = useState(false);
  const ask = async (id: CoderInfo["id"], what: "get" | "remove") => {
    setFailed("");
    setBusy(true);
    try {
      setData(await api<CodersInfo>(PATH, { body: { id, do: what } }));
    } catch (error) {
      setFailed(problemText(error));
    } finally {
      setBusy(false);
    }
  };
  if (!data && !problem) return null;
  return (
    <Group title="Helpers for bigger programs">
      <p className="mb-2.5 text-[13.5px] leading-relaxed text-[var(--color-fg-muted)]">
        When you approve a job from {name}, the helper can run commands and edit files in this box without asking again. It uses your account and sends the work to its provider. When the internet is closed, only the provider is reachable.
      </p>
      {data?.private && <p className="mb-2.5 rounded-xl border border-[var(--color-rule)] px-3.5 py-2.5 text-[13px] text-[var(--color-fg-muted)]">Private mode is on. They think at their makers’, so they rest until you switch it off under Brain.</p>}
      <ul className="grid gap-2">
        {data?.coders.map((coder) => (
          <Row
            key={coder.id} coder={coder} resting={data.private} disabled={busy || !on}
            job={jobs.find(({ subject }) => subject === coder.id)} loading={loading}
            onAsk={(what) => void ask(coder.id, what)} onOpen={(signIn) => setOpen({ coder, signIn })}
          />
        ))}
      </ul>
      <Problem text={failed || problem} />
      {open && (
        <TerminalRoom
          title={open.signIn ? `Sign in to ${open.coder.name}` : open.coder.name}
          line={open.signIn ? `This is ${open.coder.maker}’s own sign-in. Switchyard doesn’t see your password.` : "You talk to it directly here. It goes on when you close this window."}
          place={{ run: open.coder.id, ...(open.signIn ? { signIn: true } : {}) }}
          whenDone={open.signIn ? "You can close this window now." : undefined}
          onClose={() => { setOpen(null); void load(); }}
        />
      )}
    </Group>
  );
}

function Row({ coder, resting, disabled, job, loading, onAsk, onOpen }: {
  coder: CoderInfo; resting: boolean; disabled: boolean; job: Job | undefined; loading: boolean; onAsk: (what: "get" | "remove") => void; onOpen: (signIn: boolean) => void;
}) {
  const [removing, setRemoving] = useState(false);
  const busy = job?.state === "running";
  const { name, maker, version, account, asleep, hosts } = coder;
  // It was just fetched or removed, and the answer about it is on its way: don't offer what is over.
  const settling = !version && loading && job?.state === "done";
  return (
    <li className="grid gap-2.5 rounded-xl border border-[var(--color-rule)] bg-[var(--color-surface)]/60 px-3.5 py-3">
      <div className="flex items-start gap-3">
        <Hammer className="mt-0.5 size-4 shrink-0 text-[var(--color-fg-muted)]" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="text-[14px]">{name}</p>
          <p className="break-words text-[13px] text-[var(--color-fg-muted)]">{stateOf(coder, resting)}</p>
          {version && !resting && <p className="mt-0.5 text-[13px] text-[var(--color-fg-subtle)]" title={hosts.join(", ")}>The way to {maker} stays open while the internet is closed.</p>}
        </div>
        {settling && <p role="status" className="text-[13px] text-[var(--color-fg-muted)]">One moment…</p>}
        {!version && !asleep && !busy && !settling && <button type="button" disabled={disabled || resting} onClick={() => onAsk("get")} className={button.plain} aria-label={`Get ${name}`}>Get it</button>}
      </div>
      <JobLine job={job} />
      {version && !busy && (removing ? (
        <div className="flex flex-wrap items-center gap-2 text-[13px]">
          <span className="mr-auto">Remove {name} and its sign-in? What it built stays.</span>
          <button type="button" autoFocus onClick={() => setRemoving(false)} className={button.plain}>Keep it</button>
          <button type="button" disabled={disabled} onClick={() => { setRemoving(false); onAsk("remove"); }} className={button.danger}>Remove it</button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {!resting && !account && <button type="button" disabled={disabled} onClick={() => onOpen(true)} className={coder.with ? button.plain : button.strong} aria-label={`Sign in to ${name}`}>Sign in</button>}
          {!resting && coder.with && <button type="button" disabled={disabled} onClick={() => onOpen(false)} className={button.plain} aria-label={`Open ${name}`}>Open</button>}
          <span className="flex-1" />
          <button type="button" disabled={disabled || resting} onClick={() => onAsk("get")} className={button.quiet} aria-label={`Get the newest version of ${name}`}>Update</button>
          <button type="button" disabled={disabled} onClick={() => setRemoving(true)} className={button.quiet} aria-label={`Remove ${name}`}>Remove</button>
        </div>
      ))}
    </li>
  );
}
