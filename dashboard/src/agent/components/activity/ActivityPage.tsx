"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { addressOf, filterFrom, type Filter } from "@/agent/lib/activity/filters";
import { needsYou } from "@/agent/lib/activity/list";
import { useAssistant } from "@/agent/components/shell/assistant";
import { Page } from "@/agent/components/shell/Page";
import { cn } from "@/agent/lib/utils";
import { WaitingForYou, WrongNow } from "./NeedsYou";
import { OnlyHere } from "./OnlyHere";
import { Sites } from "./Sites";
import { Timeline } from "./Timeline";

const HERE = "/agent/activity";
const SITES = "?view=sites";

/** What happened here, and does anything need me? */
export function ActivityPage() {
  const params = useSearchParams();
  const { info } = useAssistant();
  const name = info?.name ?? "The assistant";
  const sites = params.get("view") === "sites";
  // The address is the only place where the view is kept, so that it can be linked and the browser's Back works.
  const show = (address: string) => window.history.pushState(null, "", `${HERE}${address}`);
  const line = info ? needsYou(info.waiting, info.wrong) : "Everything that was done here, by whom, and how it ended.";
  const [first] = useState(line);
  return (
    // KeepPlace does what browsers do by themselves in part.
    <div className="relative [overflow-anchor:none]">
      {/* As long as the head of the page is in sight, something new pushes the rest down. */}
      <div data-place aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-32" />
      <p role="status" className="sr-only">{line !== first && line}</p>
      <Page title="Activity" line={line} action={<OnlyHere />}>
        <WaitingForYou />
        <WrongNow />
        <section>
          <nav aria-label="Views" data-place className="mb-5 flex flex-wrap items-baseline gap-x-6 gap-y-1">
            <View address="" active={!sites} onShow={show}>What was done</View>
            <View address={SITES} active={sites} onShow={show}>Sites {name} asked for</View>
          </nav>
          {sites ? <Sites name={name} /> : <Timeline filter={filterFrom(params)} onFilter={(filter: Filter) => show(addressOf(filter))} />}
        </section>
      </Page>
    </div>
  );
}

function View({ address, active, onShow, children }: { address: string; active: boolean; onShow: (address: string) => void; children: React.ReactNode }) {
  return (
    <h2 className="display text-xl sm:text-2xl">
      <Link
        href={`${HERE}${address}`}
        aria-current={active ? "page" : undefined}
        // The page is here already: only its address changes.
        onNavigate={(event) => { event.preventDefault(); onShow(address); }}
        className={cn("relative inline-block border-b-2 pb-1.5 transition-colors after:absolute after:inset-x-0 after:-inset-y-2", active ? "border-[var(--color-brand)]" : "border-transparent text-[var(--color-fg-subtle)] hover:text-[var(--color-fg)]")}
      >
        {children}
      </Link>
    </h2>
  );
}
