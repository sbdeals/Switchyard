"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ArrowUp, ChevronDown, Eye, TriangleAlert, X } from "lucide-react";
import type { Choices } from "@/agent/lib/activity/feed";
import { addressOf, ALL, whoOf, type Filter } from "@/agent/lib/activity/filters";
import { byDay, newAbove, type List } from "@/agent/lib/activity/list";
import { useAssistant } from "@/agent/components/shell/assistant";
import { useLive } from "@/agent/components/shell/live";
import { button, Problem, Waiting } from "@/agent/components/shell/panel-ui";
import { useMinute } from "@/agent/components/shell/use-minute";
import { cn } from "@/agent/lib/utils";
import { DaySection } from "./DaySection";
import { EntryLine } from "./EntryLine";
import { goOnFrom, KeepPlace } from "./KeepPlace";
import { useFeed } from "./use-feed";
import { useLast } from "./use-last";

/** Everything that was done, newest first, day by day. */
export function Timeline({ filter, onFilter }: { filter: Filter; onFilter: (filter: Filter) => void }) {
  const { list, old, problem, busy, again, older } = useFeed(addressOf(filter));
  const { data: choices, load } = useLast<Choices>("/api/agent/activity/choices", { again: (event) => event.type === "apps" });
  useLive((event) => {
    if (event.type !== "activity" || !list || !choices) return;
    const who = whoOf(event.entry.actor, list.me);
    if (!choices.people.some((one) => one.who === who)) void load();
  });
  const now = useMinute();
  const gone = new Set(choices?.apps.filter(({ here }) => !here).map(({ id }) => id));
  const { start, unseen } = useUnseen(list);
  const end = useRef<HTMLDivElement>(null);
  const clear = () => { goOnFrom(start); onFilter({ ...ALL, looks: filter.looks }); };
  return (
    <div>
      <Filters filter={filter} choices={choices} onFilter={onFilter} onClear={clear} />
      <div ref={start} tabIndex={-1} className="mt-5 scroll-mt-6 outline-none">
        {unseen > 0 && (
          // Beside or below the day, where it covers no entry.
          <div className="sticky top-2 z-20 h-0 text-right lg:top-[5.75rem] lg:text-left">
            <button
              type="button"
              onClick={() => {
                goOnFrom(start);
                start.current?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
              }}
              className="inline-flex items-center gap-1.5 rounded-full bg-[var(--color-brand-strong)] px-3.5 py-1.5 text-[13px] font-semibold text-white shadow-lg shadow-[var(--color-shadow)]/40 hover:bg-[var(--color-brand-deep)]"
            >
              <ArrowUp className="size-3.5" aria-hidden="true" /> {unseen} new
            </button>
          </div>
        )}
        {problem.text && !problem.older && (
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <Problem text={problem.text} />
            <button type="button" onClick={() => { goOnFrom(start); again(); }} disabled={busy} className={button.plain}>Try again</button>
          </div>
        )}
        {!list ? !problem.text && <Waiting lines={6} /> : list.entries.length === 0 ? <Nothing filter={filter} onClear={clear} /> : (
          <div aria-busy={old} className={cn("transition-opacity", old && "opacity-50")}>
            <KeepPlace>
              {byDay(list.entries).map(({ day, entries }) => (
                <DaySection key={day} at={entries[0].at} now={now}>
                  {entries.map((entry) => (
                    <EntryLine key={entry.id} entry={entry} me={list.me} fresh={list.fresh.has(entry.id)} gone={gone.has(entry.target?.id ?? "")} />
                  ))}
                </DaySection>
              ))}
            </KeepPlace>
            {/* In line with the entries: under who did it. */}
            <div ref={end} tabIndex={-1} className="relative pl-11 text-[13px] outline-none text-[var(--color-fg-subtle)] md:pl-[6.75rem] lg:ml-[8.75rem]">
              {list.older ? (
                <div className="grid justify-items-start gap-2.5">
                  <button type="button" onClick={() => { goOnFrom(end); older(); }} disabled={busy} className={button.plain}>{busy ? "Getting older ones…" : "Show older ones"}</button>
                  <Problem text={problem.older ? problem.text : ""} />
                </div>
              ) : (
                <>
                  <span aria-hidden="true" className="absolute left-3 h-0.5 w-3 rounded bg-[var(--color-border-strong)] md:left-[5rem]" />
                  <p className="-translate-y-2.5">This is where the list begins.</p>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** How many came in on top since the beginning of the list went out of sight. */
function useUnseen(list: List | null) {
  const start = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState<string | null>(null);
  const moved = useEffectEvent((below: boolean) => setSeen((was) => (below ? was ?? list?.entries[0]?.id ?? "" : null)));
  useEffect(() => {
    // The upper edge of the screen is inside the list: its beginning is above.
    const observer = new IntersectionObserver(([{ isIntersecting }]) => moved(isIntersecting), { rootMargin: "0px 0px -100% 0px" });
    observer.observe(start.current!);
    return () => observer.disconnect();
  }, []);
  return { start, unseen: list ? newAbove(list, seen) : 0 };
}

function Nothing({ filter, onClear }: { filter: Filter; onClear: () => void }) {
  const { info } = useAssistant();
  const all = addressOf({ ...filter, looks: false }) === "";
  return (
    <div className="rounded-2xl border border-dashed border-[var(--color-border-strong)] px-6 py-12 text-center">
      <p className="display text-xl">{all ? "Nothing was done yet" : filter.failed ? "Nothing failed" : "Nothing like that in the list"}</p>
      <p className="mx-auto mt-2 max-w-sm text-balance text-sm leading-relaxed text-[var(--color-fg-muted)]">
        {all ? `Whatever you or ${info?.name ?? "your assistant"} change here will be in this list, with how it ended.` : "This is only a part of the list: you chose what to see."}
      </p>
      {!all && <button type="button" onClick={onClear} className={cn(button.plain, "mt-5")}>Show the whole list</button>}
    </div>
  );
}

function Filters({ filter, choices, onFilter, onClear }: {
  filter: Filter; choices: Choices | null; onFilter: (filter: Filter) => void; onClear: () => void;
}) {
  const { who, app, failed, looks } = filter;
  const here = choices?.apps.filter((one) => one.here) ?? [];
  const deleted = choices?.apps.filter((one) => !one.here) ?? [];
  // A linked view can be about somebody or something that isn't in the list (anymore).
  const nobody = who && !choices?.people.some((one) => one.who === who);
  const nothing = app && !choices?.apps.some((one) => one.id === app);
  return (
    <div role="group" aria-label="What to show" className="flex flex-wrap items-center gap-2" data-place>
      <Choose label="Who did it" value={who} onChange={(next) => onFilter({ ...filter, who: next })}>
        <option value="">Everybody</option>
        {nobody && <option value={who}>{who === "me" ? "You" : who === "assistant" ? "The assistant" : who.slice(who.indexOf(":") + 1)}</option>}
        {choices?.people.map((one) => <option key={one.who} value={one.who}>{one.name}</option>)}
      </Choose>
      <Choose label="Which app" value={app} onChange={(next) => onFilter({ ...filter, app: next })}>
        <option value="">All apps</option>
        {nothing && <option value={app}>{choices ? "An app that is gone" : "One app"}</option>}
        {here.map((one) => <option key={one.id} value={one.id}>{one.name}</option>)}
        {deleted.length > 0 && <optgroup label="Deleted">{deleted.map((one) => <option key={one.id} value={one.id}>{one.name}</option>)}</optgroup>}
      </Choose>
      <Toggle on={failed} onChange={(next) => onFilter({ ...filter, failed: next })}><TriangleAlert className="size-3.5 max-sm:hidden" aria-hidden="true" /> Only what failed</Toggle>
      <Toggle on={looks} onChange={(next) => onFilter({ ...filter, looks: next })}><Eye className="size-3.5" aria-hidden="true" /> Show what they looked at</Toggle>
      {(who || app || failed) && <button type="button" onClick={onClear} className={button.quiet}><X className="size-3.5" aria-hidden="true" /> Show all</button>}
    </div>
  );
}

const chip = (on: boolean) => cn(
  "h-9 rounded-full border text-[13px] font-medium transition-colors",
  on ? "border-[var(--color-brand)] bg-[var(--color-brand-soft)] text-[var(--color-fg)]"
    : "border-[var(--color-border-strong)] bg-transparent text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-fg)]",
);

function Choose({ label, value, onChange, children }: { label: string; value: string; onChange: (value: string) => void; children: React.ReactNode }) {
  return (
    <span className="relative inline-flex min-w-0">
      <select aria-label={label} value={value} onChange={(event) => onChange(event.target.value)} className={cn(chip(value !== ""), "max-w-44 cursor-pointer appearance-none truncate [field-sizing:content] pl-3.5 pr-8 [&_optgroup]:bg-[var(--color-bg-elevated)] [&_option]:bg-[var(--color-bg-elevated)] [&_option]:text-[var(--color-fg)]")}>
        {children}
      </select>
      <ChevronDown className="pointer-events-none absolute right-3 top-1/2 size-3.5 -translate-y-1/2 text-[var(--color-fg-subtle)]" aria-hidden="true" />
    </span>
  );
}

function Toggle({ on, onChange, children }: { on: boolean; onChange: (on: boolean) => void; children: React.ReactNode }) {
  return <button type="button" aria-pressed={on} onClick={() => onChange(!on)} className={cn(chip(on), "inline-flex items-center gap-1.5 px-3.5")}>{children}</button>;
}
