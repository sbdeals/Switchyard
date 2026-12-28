"use client";

import Link from "next/link";
import { memo, useId, useState } from "react";
import { Check, CircleQuestionMark, Eye, GitBranch, Hand, Server, TriangleAlert, UserRound } from "lucide-react";
import { conversationHref, serviceHref } from "@/agent/lib/deeplink";
import { isLook, nameFor } from "@/agent/lib/activity/filters";
import { around, clock } from "@/agent/lib/activity/list";
import type { ActivityEntry, Actor, ActorKind } from "@/agent/lib/core/types";
import { Mark } from "@/agent/components/shell/Mark";
import { button } from "@/agent/components/shell/panel-ui";
import { duration } from "@/agent/components/shell/words";
import { Since } from "@/agent/components/talk/Steps";
import { cn } from "@/agent/lib/utils";

const APPS: readonly string[] = ["application", "compose", "database"];

/** One thing that was done: who, what, how it ended. It opens for the rest. */
export const EntryLine = memo(function EntryLine({ entry, me, fresh, gone }: {
  entry: ActivityEntry; me: readonly string[];
  /** It came in while the page was open. */
  fresh: boolean;
  /** Its app was deleted since. */
  gone: boolean;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const { actor, target, result, error } = entry;
  const look = isLook(entry);
  const failed = result === "failed";
  const at = new Date(entry.at);
  const conversation = actor.conversationId;
  return (
    <li
      data-place
      className={cn(
        "relative [--line:1.125rem] before:absolute before:left-[calc(var(--line)-1px)] before:top-0 before:h-2 before:w-0.5 before:bg-[var(--color-border-strong)] after:absolute after:bottom-0 after:left-[calc(var(--line)-1px)] after:top-10 after:w-0.5 after:bg-[var(--color-border-strong)] md:[--line:5.375rem] last:pb-4 lg:last:pb-6",
        failed && "py-0.5",
      )}
    >
      <div className={cn("relative rounded-xl transition-colors wrap-anywhere", failed ? "bg-[var(--color-danger-soft)]" : open ? "bg-[var(--color-surface)]" : "hover:bg-[var(--color-surface)]")}>
        {fresh && (
          <span aria-hidden="true" className="pointer-events-none absolute inset-0 rounded-xl bg-[var(--color-brand)]/20 opacity-0 transition-opacity duration-[2500ms] starting:opacity-100 motion-reduce:hidden" />
        )}
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen((value) => !value)}
          className="relative grid w-full grid-cols-[2.25rem_minmax(0,1fr)] gap-x-2 rounded-xl py-2.5 pr-3 text-left md:grid-cols-[3.5rem_2.25rem_6.5rem_minmax(0,1fr)_auto] lg:grid-cols-[3.5rem_2.25rem_10.5rem_minmax(0,1fr)_auto]"
        >
          <Stop actor={actor} failed={failed} running={result === "waiting"} quiet={look} />
          <span className="min-w-0 md:col-start-4 md:row-start-1">
            <span className={cn("block text-[14.5px] leading-6", look ? "text-[var(--color-fg-subtle)]" : "text-[var(--color-fg-muted)]", failed && "text-[var(--color-fg)]", !open && "line-clamp-2 md:line-clamp-1")}>
              {look && <Eye className="mr-1.5 inline size-3.5 align-[-2px]" aria-label="Only looked:" />}
              <Title title={entry.title} app={target?.name ?? ""} />
            </span>
            {error && <span className={cn("mt-0.5 block text-[13.5px] leading-snug", failed ? "text-[var(--color-danger)]" : "text-[var(--color-fg-muted)]", !open && "line-clamp-2")}>{error}</span>}
          </span>
          <span className="col-start-2 flex min-w-0 flex-wrap gap-x-1.5 text-xs leading-6 text-[var(--color-fg-subtle)] md:contents">
            <span className="min-w-0 truncate md:col-start-3 md:row-start-1 md:text-[13.5px]"><span className="sr-only">by </span>{nameFor(actor, me)}</span>
            <time dateTime={at.toISOString()} className="whitespace-nowrap tabular-nums before:mr-1.5 before:content-['·'] md:col-start-1 md:row-start-1 md:text-right md:before:hidden">
              {clock(entry.at)}
            </time>
            <span className="flex h-6 items-center before:mr-1.5 before:content-['·'] md:col-start-5 md:row-start-1 md:pl-3 md:before:hidden"><Ending entry={entry} /></span>
          </span>
        </button>
        {open && <div id={id} className="grid gap-3 pb-4 pl-11 pr-4 md:pl-[13.75rem] lg:pl-[17.75rem]">
          {entry.detail && <p className="max-h-72 overflow-auto whitespace-pre-wrap text-[13.5px] leading-relaxed text-[var(--color-fg-muted)]">{entry.detail}</p>}
          <p className="text-pretty text-xs text-[var(--color-fg-subtle)]">
            {at.toLocaleString(undefined, { dateStyle: "full", timeStyle: "medium" })}
            {target?.project && `, in the project ${target.project}`}
            {entry.approvalId && result !== "refused" && ", with an owner's OK"}
          </p>
          {(conversation || (target && APPS.includes(target.kind))) && (
            <div className="flex flex-wrap items-center gap-2">
              {target && APPS.includes(target.kind) && (gone
                ? <p className="text-[13px] text-[var(--color-fg-muted)]">{target.name} doesn&apos;t exist anymore.</p>
                : <Link href={serviceHref(target.id)} className={button.plain}>Open {target.name}</Link>)}
              {conversation && <Link href={conversationHref(conversation)} className={button.plain}>Look at the conversation</Link>}
            </div>
          )}
        </div>}
      </div>
    </li>
  );
});

/** The app stands out, so that the eye finds it when it runs down the list. */
function Title({ title, app }: { title: string; app: string }) {
  const name = (text: string) => <span className="font-medium text-[var(--color-fg)]">{text}</span>;
  const parts = around(title, app);
  if (parts) return <>{parts[0]}{name(parts[1])}{parts[2]}</>;
  return <>{title}{app && <> · {name(app)}</>}</>;
}

function Ending({ entry: { action, result, ms, at } }: { entry: ActivityEntry }) {
  const took = ms === null ? "" : duration(ms);
  const line = "inline-flex items-center gap-1.5 tabular-nums";
  if (result === "waiting") return <span className={line}><span className="font-medium text-[var(--color-fg)]">Under way</span><Since at={at} /></span>;
  // The owner said no, or nobody answered. The line says which when it is opened.
  if (result === "refused") return <span className={line}><Hand className="size-3.5" aria-hidden="true" /> Not done</span>;
  if (result === "unknown") return <span className={line}><CircleQuestionMark className="size-3.5" aria-hidden="true" /> Not known</span>;
  if (result === "failed") {
    return (
      <span className={line}>
        <span className="font-semibold text-[var(--color-danger)]">{action.startsWith("incident.") ? "Problem" : "Failed"}</span>{took}
      </span>
    );
  }
  return <span className={line}><Check className="size-3.5" role="img" aria-label="Done" />{took}</span>;
}

const LOOK: Record<ActorKind, string> = {
  owner: "border-[var(--color-border-strong)] bg-[var(--color-surface-hover)] text-[var(--color-fg)]",
  assistant: "border-transparent bg-[var(--color-brand-strong)] text-white",
  agent: "border-[var(--color-brand)] text-[var(--color-brand)]",
  system: "border-[var(--color-border-strong)] text-[var(--color-fg-muted)]",
};

/** Whoever did it, as a stop on the line: assistants by their first letter, people and machines by a sign. */
function Stop({ actor: { kind, name }, failed, running, quiet }: { actor: Actor; failed: boolean; running: boolean; quiet: boolean }) {
  const sign = "size-3.5";
  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative mx-auto grid size-6 place-items-center rounded-full border-[1.5px] text-[11px] font-semibold leading-none md:col-start-2 md:row-start-1",
        failed ? "border-transparent bg-[var(--color-danger)] text-[var(--color-bg)]" : LOOK[kind], quiet && "opacity-60",
      )}
    >
      {running && <span className="absolute -inset-1 animate-pulse rounded-full border-2 border-[var(--color-brand)] motion-reduce:animate-none" />}
      {kind === "assistant" || kind === "agent" ? [...name][0]?.toUpperCase()
        : kind === "owner" ? <UserRound className={sign} />
          : name === "Switchyard" ? failed ? <TriangleAlert className={sign} /> : <Mark className="size-4" />
            : name === "Dokploy" ? <Server className={sign} /> : <GitBranch className={sign} />}
    </span>
  );
}
