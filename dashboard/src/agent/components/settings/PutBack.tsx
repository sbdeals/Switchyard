"use client";

import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AppWindow, ArrowLeft, ChevronRight, Database, Layers, Loader2 } from "lucide-react";
import type { CopyChoice, CopyView, RestorePlan } from "@/agent/lib/backup/types";
import { api, problemText } from "@/agent/components/shell/api";
import { button, Problem, Waiting } from "@/agent/components/shell/panel-ui";
import { bytes } from "@/agent/components/shell/words";
import { useDialogFocus } from "@/agent/components/use-focus-trap";
import { cn } from "@/agent/lib/utils";
import { andList } from "./backup-words";

type Wanted = CopyChoice | "everything";

/** From one copy: first what should be put back, then what exactly that does, then it is done. */
export function PutBack({ copy, when, onClose }: { copy: CopyView; when: string; onClose: () => void }) {
  const [wanted, setWanted] = useState<Wanted | null>(null);
  // Until there is an answer it stays: nobody would hear that nothing was started.
  const [busy, setBusy] = useState(false);
  const close = () => { if (!busy) onClose(); };
  const id = useId();
  const ref = useDialogFocus<HTMLDivElement>(close);
  return createPortal(
    <div className="agent-theme fixed inset-0 z-[100] flex items-end justify-center sm:items-center sm:p-4">
      <div className="absolute inset-0 bg-black/60" onClick={close} />
      <div
        ref={ref} role="dialog" aria-modal="true" aria-labelledby={`${id}-title`}
        className="relative flex max-h-[88dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-2xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] shadow-2xl sm:rounded-2xl"
      >
        {wanted
          ? <Agree key={wanted === "everything" ? "" : wanted.app} titleId={`${id}-title`} copy={copy} wanted={wanted} busy={busy} onBusy={setBusy} onBack={() => setWanted(null)} onClose={onClose} />
          : <Choose titleId={`${id}-title`} copy={copy} when={when} onChoose={setWanted} onClose={onClose} />}
      </div>
    </div>,
    document.body,
  );
}

/** One step takes the place of the other, and with it goes the button that had the focus. */
function useStepFocus() {
  const headline = useRef<HTMLHeadingElement>(null);
  useEffect(() => { headline.current?.focus(); }, []);
  return headline;
}

function Choose({ titleId, copy, when, onChoose, onClose }: { titleId: string; copy: CopyView; when: string; onChoose: (wanted: Wanted) => void; onClose: () => void }) {
  const { whole } = copy;
  const projects = new Set(copy.choices.map(({ project }) => project)).size;
  const headline = useStepFocus();
  return (
    <>
      <div className="px-5 pb-3 pt-5">
        <h2 ref={headline} tabIndex={-1} id={titleId} className="display text-2xl outline-none">What should be put back?</h2>
        <p className="mt-1 text-[13.5px] text-[var(--color-fg-muted)]">From the copy of {when}. You see what will happen before anything does.</p>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-2">
        {whole && <Option icon={Layers} name="Everything" line="All apps with their saved data, all settings, and Switchyard itself" onClick={() => onChoose("everything")} />}
        {!whole && !copy.only.length && <p className="mb-3 text-[13.5px] text-[var(--color-fg-muted)]">The settings of all your apps aren&apos;t in this copy, so everything can&apos;t be put back from it. Single apps can.</p>}
        {whole && copy.choices.length > 0 && <p className="mb-1.5 mt-4 text-[13px] font-medium text-[var(--color-fg-muted)]">Or only one of them</p>}
        <ul className="grid grid-cols-1 gap-1.5">
          {copy.choices.map((choice) => (
            <li key={choice.app}>
              <Option
                icon={choice.kind === "database" ? Database : AppWindow} name={choice.name} onClick={() => onChoose(choice)}
                line={[choice.gone && "deleted since", projects > 1 && choice.project, choice.data && bytes(choice.bytes)].filter(Boolean).join(" · ")}
              />
            </li>
          ))}
        </ul>
        {copy.empty.length > 0 && copy.choices.length > 0 && (
          <p className="mt-3 text-[13px] leading-relaxed text-[var(--color-fg-muted)]">{andList(copy.empty.map((name) => `“${name}”`))} {copy.empty.length > 1 ? "aren’t" : "isn’t"} in this list, because {copy.empty.length > 1 ? "they had" : "it had"} saved nothing that could be put back.</p>
        )}
        {copy.beside && <p className="mt-3 text-[13px] leading-relaxed text-[var(--color-fg-muted)]">{copy.beside}</p>}
        {!whole && !copy.choices.length && <p className="py-3 text-[13.5px] text-[var(--color-fg-muted)]">There is nothing in it that could be put back.</p>}
      </div>
      <div className="flex justify-end px-5 pb-5 pt-3">
        <button type="button" onClick={onClose} className={button.plain}>Cancel</button>
      </div>
    </>
  );
}

function Option({ icon: Icon, name, line, onClick }: { icon: typeof Layers; name: string; line: string; onClick: () => void }) {
  return (
    <button
      type="button" onClick={onClick}
      className="flex w-full items-center gap-3 rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-surface)] px-3.5 py-2.5 text-left transition-colors hover:border-[var(--color-border-control)] hover:bg-[var(--color-surface-hover)]"
    >
      <Icon className="size-4 shrink-0 text-[var(--color-fg-muted)]" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[14px] font-medium">{name}</span>
        {line && <span className="block text-[13px] text-[var(--color-fg-muted)]">{line}</span>}
      </span>
      <ChevronRight className="size-4 shrink-0 text-[var(--color-fg-subtle)]" aria-hidden="true" />
    </button>
  );
}

function Agree({ titleId, copy, wanted, busy, onBusy, onBack, onClose }: { titleId: string; copy: CopyView; wanted: Wanted; busy: boolean; onBusy: (busy: boolean) => void; onBack: () => void; onClose: () => void }) {
  const [answer, setAnswer] = useState<{ query: string; plan: RestorePlan } | null>(null);
  const [also, setAlso] = useState<string[] | null>(null);
  const [problem, setProblem] = useState("");
  const path = `/api/agent/backups/${encodeURIComponent(copy.id)}/restore`;
  const apps = wanted === "everything" ? [] : [wanted.app, ...(also ?? [])];
  const query = apps.map((app) => `app=${encodeURIComponent(app)}`).join("&");
  const [databases, setDatabases] = useState<RestorePlan["also"]>([]);
  // The last one stays in view while the next is on its way, but only what is asked for right now can be agreed to.
  const plan = answer?.plan;
  const current = answer?.query === query;
  const headline = useStepFocus();

  useEffect(() => {
    const request = new AbortController();
    api<RestorePlan>(`${path}?${query}`, { signal: request.signal }).then((next) => {
      setAnswer({ query, plan: next });
      setProblem("");
      // An app without what it wrote into its database is only half of it: together, unless the owner says otherwise.
      if (also === null && next.also.length) { setDatabases(next.also); setAlso(next.also.map(({ app }) => app)); }
    }).catch((error) => { if (!request.signal.aborted) setProblem(problemText(error)); });
    return () => request.abort();
  }, [path, query, also]);

  const start = async () => {
    onBusy(true);
    setProblem("");
    try {
      await api(path, { body: { ...(wanted === "everything" ? { everything: true } : { apps }), without: plan?.without } });
      onClose();
    } catch (error) {
      setProblem(problemText(error));
      onBusy(false);
    }
  };

  return (
    <form className="flex min-h-0 flex-col" onSubmit={(event) => { event.preventDefault(); if (current && !busy) void start(); }}>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-4">
        <button type="button" onClick={onBack} disabled={busy} className={cn(button.quiet, "-ml-2.5")}><ArrowLeft className="size-3.5" aria-hidden="true" /> Something else</button>
        {/* What will be gone comes a moment later, and is read out then. */}
        <div aria-live="polite">
          <h2 ref={headline} tabIndex={-1} id={titleId} className="display mt-1.5 break-words text-2xl leading-tight outline-none">{plan ? `${plan.title}?` : problem ? "This can't be put back right now" : "One moment…"}</h2>
          {plan?.why && <p className="mt-1.5 text-[14px] font-medium">{plan.why}</p>}
          {plan && (
            <ul className="mt-3 grid list-disc gap-1 rounded-xl border border-[var(--color-ask-border)] bg-[var(--color-ask-bg)] py-3 pl-8 pr-4 text-[13.5px] leading-relaxed text-[var(--color-ask-fg)]">
              {plan.lines.map((line) => <li key={line}>{line}</li>)}
            </ul>
          )}
        </div>
        {!plan && !problem && <div className="mt-4"><Waiting lines={2} /></div>}
        {databases.map(({ app, name }) => (
          <label key={app} className="mt-3 flex cursor-pointer items-start gap-2.5 text-[14px]">
            <input
              type="checkbox" checked={also?.includes(app) ?? false} disabled={busy} className="mt-0.5 size-4 accent-[var(--color-brand-strong)]"
              onChange={(event) => setAlso((now) => (event.target.checked ? [...(now ?? []), app] : (now ?? []).filter((one) => one !== app)))}
            />
            <span>Together with “{name}”<span className="block text-[13px] text-[var(--color-fg-muted)]">It keeps things in this database. If only one of the two goes back, they may not fit together.</span></span>
          </label>
        ))}
        <div className="mt-3 empty:hidden"><Problem text={problem} /></div>
      </div>
      <div className="flex flex-wrap justify-end gap-2 px-5 pb-5 pt-4">
        <button type="button" onClick={onClose} disabled={busy} className={button.plain}>No, don&apos;t</button>
        <button type="submit" disabled={!current || busy} className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--color-warn-solid)] px-4 py-2 text-[13px] font-semibold text-[var(--color-on-warn)] transition-[filter] hover:brightness-110 disabled:opacity-50">
          {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}{plan?.verb ?? "Put it back"}
        </button>
      </div>
    </form>
  );
}
