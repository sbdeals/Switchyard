"use client";

import { useState } from "react";
import { Ban, Globe } from "lucide-react";
import { clock } from "@/agent/lib/activity/list";
import { KNOWN, type Day, type Site } from "@/agent/lib/activity/sites";
import { button, Problem, Waiting } from "@/agent/components/shell/panel-ui";
import { useLoad } from "@/agent/components/shell/use-load";
import { useMinute } from "@/agent/components/shell/use-minute";
import { cn } from "@/agent/lib/utils";
import { DaySection } from "./DaySection";

/** So many per day are shown at first. */
const SHOWN = 12;

/** Where the assistant's computer wanted to go. */
export function Sites({ name }: { name: string }) {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const { data, problem } = useLoad<{ internet: boolean; days: Day[] }>(`/api/agent/activity/sites?zone=${encodeURIComponent(zone)}`, {
    again: (event) => event.type === "settings" && (event.area === "computer" || event.area === "assistant"),
  });
  const now = useMinute();
  if (!data) return problem ? <Problem text={problem} /> : <Waiting lines={6} />;
  return (
    <div>
      <p className="max-w-xl text-[15px] leading-relaxed text-[var(--color-fg-muted)]">
        {name}&apos;s own computer can only get out through a door that writes down every site.{" "}
        {data.internet ? "The door is open right now." : "The door is closed right now."}{" "}
        A site it asks for again and again counts once a minute.
      </p>
      <Problem text={problem} />
      <div className="mt-7">
        {data.days.length === 0 && <p className="text-[15px]">It hasn&apos;t asked for a site yet.</p>}
        {data.days.map(({ sites }) => <SitesOfDay key={new Date(sites[0].last).toDateString()} sites={sites} now={now} />)}
      </div>
    </div>
  );
}

function SitesOfDay({ sites, now }: { sites: Site[]; now: number }) {
  const [all, setAll] = useState(false);
  const more = sites.length - SHOWN;
  return (
    <DaySection at={sites[0].last} now={now}>
      {sites.slice(0, all ? undefined : SHOWN).map((site) => (
        <li key={`${site.host} ${site.allowed} ${site.reason}`} className="grid grid-cols-[1.75rem_minmax(0,1fr)_auto] items-baseline gap-x-2 py-1.5 pr-3 text-[14.5px] leading-6 last:pb-5 lg:last:pb-7">
          {site.allowed ? <Globe className="size-4 translate-y-0.5 text-[var(--color-fg-subtle)]" aria-hidden="true" /> : <Ban className="size-4 translate-y-0.5 text-[var(--color-fg)]" aria-hidden="true" />}
          <span className={cn("min-w-0 break-words", site.allowed && "text-[var(--color-fg-muted)]")}>{site.host}</span>
          <span className="text-xs tabular-nums text-[var(--color-fg-subtle)]">
            {site.times > 1 && `${site.times} times, last at `}{clock(site.last)}
          </span>
          {(!site.allowed || KNOWN[site.host]) && (
            <span className="col-span-2 col-start-2 text-[13.5px] leading-snug text-[var(--color-fg-muted)]">{site.allowed ? KNOWN[site.host] : `Not let through: ${site.reason}`}</span>
          )}
        </li>
      ))}
      {more > 0 && !all && <li className="pb-5 pt-2 lg:pb-7"><button type="button" onClick={() => setAll(true)} className={button.plain}>Show {more} more</button></li>}
    </DaySection>
  );
}
