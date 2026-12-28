"use client";

import { useId, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2, Trash2 } from "lucide-react";
import { CODERS } from "@/agent/lib/assistant/coder-list";
import type { AssistantChoices } from "@/agent/lib/assistant/types";
import type { Job } from "@/agent/lib/core/types";
import { api, problemText } from "@/agent/components/shell/api";
import { JobLine } from "@/agent/components/shell/jobs";
import { button, Problem } from "@/agent/components/shell/panel-ui";
import { useDialogFocus } from "@/agent/components/use-focus-trap";
import { cn } from "@/agent/lib/utils";
import { andList } from "./backup-words";
import { Row } from "./Section";

/** Not only asleep: gone. `job`: how far that is. */
export function RemoveAssistant({ choices, job }: { choices: AssistantChoices; job: Job | undefined }) {
  const [open, setOpen] = useState(false);
  const { name } = choices.settings;
  return (
    <>
      <Row
        title={`Remove ${name} for good`}
        line="With its memory and everything you talked about. Your apps stay."
        action={
          <button type="button" onClick={() => setOpen(true)} className={cn(button.plain, "border-[var(--color-danger)]/50 text-[var(--color-danger)] hover:bg-[var(--color-danger-soft)]")}>
            <Trash2 className="size-3.5" aria-hidden="true" /> Remove {name}
          </button>
        }
      >
        {job && job.state !== "done" && <JobLine job={job} stoppable={false} />}
      </Row>
      {open && <Ask choices={choices} onClose={() => setOpen(false)} />}
    </>
  );
}

function Ask({ choices: { settings, copies }, onClose }: { choices: AssistantChoices; onClose: () => void }) {
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const id = useId();
  // Until there is an answer it stays: nobody would hear that it is still there.
  const close = () => { if (!busy) onClose(); };
  const ref = useDialogFocus<HTMLDivElement>(close);
  const { name, coders, folders } = settings;
  const goes = [
    `What ${name} remembers, and the files it made for itself`,
    `Its own computer${coders.length ? `, with ${andList(coders.map((coder) => CODERS[coder].name))} and ${coders.length > 1 ? "their sign-ins" : "its sign-in"}` : ""}`,
    "Everything you talked about, and its planned tasks",
    "Its programs, about 6 GB",
  ];
  const stays = [
    "Your apps, with all they have saved",
    ...(folders.length ? ["The files in the folders you opened for it. The folders are closed again"] : []),
    "The list of what was done, under Activity",
    "The brain and the voice you chose, ready for the next one",
    ...(copies ? [copies.nightly
      ? `Its memory in the copies of the last nights. After ${copies.keep} nights these are thrown away, too`
      : `Its memory in the copies you have made, until ${copies.keep} newer ones have taken their place`] : []),
    ...(copies?.before ? ["Its memory in a copy that was made before something was put back, until there are three newer ones like it"] : []),
  ];
  const remove = async () => {
    setProblem("");
    setBusy(true);
    try {
      await api("/api/agent/assistant", { method: "DELETE" });
      onClose();
    } catch (error) {
      setProblem(problemText(error));
      setBusy(false);
    }
  };
  return createPortal(
    <div className="agent-theme fixed inset-0 z-[100] flex items-end justify-center sm:items-center sm:p-4">
      <div className="absolute inset-0 bg-black/60" onClick={close} />
      <div
        ref={ref} role="alertdialog" aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-line`}
        className="relative flex max-h-[88dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-2xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] shadow-2xl sm:rounded-2xl"
      >
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-5">
          <h2 id={`${id}-title`} className="display text-2xl leading-tight">Remove {name}?</h2>
          <p id={`${id}-line`} className="mt-1.5 text-[14px] leading-relaxed text-[var(--color-fg-muted)]">This can&apos;t be undone. If {name} is busy, it stops at once.</p>
          <List title="This goes" lines={goes} />
          <List title="This stays" lines={stays} />
          <div className="mt-3 empty:hidden"><Problem text={problem} /></div>
        </div>
        <div className="flex flex-wrap justify-end gap-2 px-5 pb-5 pt-5">
          <button type="button" data-autofocus onClick={onClose} disabled={busy} className={button.plain}>No, don&apos;t</button>
          <button type="button" onClick={() => void remove()} disabled={busy} className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--color-danger-solid)] px-4 py-2 text-[13px] font-semibold text-white transition-[filter] hover:brightness-110 disabled:opacity-50">
            {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Trash2 className="size-3.5" aria-hidden="true" />} Remove {name}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function List({ title, lines }: { title: string; lines: readonly string[] }) {
  return (
    <>
      <h3 className="mt-4 text-[13px] font-medium text-[var(--color-fg-muted)]">{title}</h3>
      <ul className="mt-1.5 grid list-disc gap-1 pl-5 text-[14px] leading-relaxed marker:text-[var(--color-fg-subtle)]">{lines.map((line) => <li key={line}>{line}</li>)}</ul>
    </>
  );
}
