"use client";

import { useState } from "react";
import { Check } from "lucide-react";
import type { AssistantInfo } from "@/agent/lib/assistant/types";
import type { Job } from "@/agent/lib/core/types";
import { KITS, PARTS, type KitId } from "@/agent/lib/kits/catalogue";
import type { KitView } from "@/agent/lib/kits/types";
import { useAssistant } from "@/agent/components/shell/assistant";
import { JobLine } from "@/agent/components/shell/jobs";
import { Card } from "@/agent/components/shell/Page";
import { Problem, Waiting } from "@/agent/components/shell/panel-ui";
import { cn } from "@/agent/lib/utils";
import { KitPicture } from "./KitPicture";
import { useAsk } from "./parts";
import { Ready } from "./Ready";
import { SetUp } from "./SetUp";

/** Only what is true: a brain that is somewhere else gets to see what the assistant reads. */
function whereTheyAre(info: AssistantInfo | null): string {
  const brain = info?.on ? info.brain : null;
  if (brain && !brain.local) return `They stay on this computer, but ${info!.name} thinks with ${brain.label}, so what it reads in them is sent there.`;
  return `They stay on ${brain?.elsewhere ? "your own computers" : "this computer"}.`;
}

/** Everything for one purpose. `kit`: how it stood at `at`. Null while that is still being looked up. */
export function Kit({ id, kit, at, job, reload }: { id: KitId; kit: KitView | null; at: number; job: Job | undefined; reload: () => Promise<void> }) {
  const { info } = useAssistant();
  const { name, line, parts } = KITS[id];
  const assistant = info?.on ? info.name : null;
  const ready = kit?.parts.filter(({ state }) => state === "ready") ?? [];
  const running = job?.state === "running";
  // Until the news are here, it would look as if the work had stopped halfway.
  const working = running || (job?.finishedAt ?? 0) > at;
  // Only setting up has a percentage. Everything else is over in a moment, and better not stopped in the middle.
  const long = running && job.progress !== null;
  const [opened] = useState(Date.now);
  const asking = useAsk();
  const usable = ready.filter(({ trouble, starting }) => !trouble && !starting).map((part) => part.id);
  const canAsk = assistant !== null && usable.length > 0;

  return (
    <Card className="grid min-w-0 grid-cols-1 gap-6 p-5 sm:p-7">
      <header className="flex items-center gap-5 sm:gap-7">
        <KitPicture kit={id} lit={usable.length > 0} className="w-24 shrink-0 sm:w-32" />
        <div className="min-w-0">
          <h2 className="display text-[28px] leading-tight sm:text-[32px]">{name}</h2>
          <p className="mt-1.5 max-w-lg text-[15px] leading-relaxed text-[var(--color-fg-muted)]">{line}{id === "office" && ` ${whereTheyAre(info)}`}</p>
        </div>
      </header>

      {job && (running || job.state === "failed") && (
        <div className="grid gap-2.5">
          <JobLine job={job} stoppable={long} />
          {long && <p className="text-[13px] text-[var(--color-fg-muted)]">You can leave this page. It goes on, and if something interrupts it, nothing is lost.</p>}
        </div>
      )}
      {/* What went well before this page was opened is no news any more. */}
      {job?.state === "done" && job.finishedAt! >= opened && job.note && !ready.some(({ trouble }) => trouble) && (
        <p role="status" className="flex items-start gap-2.5 rounded-xl border border-[var(--color-ok)]/35 bg-[var(--color-ok-soft)] px-3.5 py-2.5 text-[14px] leading-relaxed">
          <Check className="mt-1 size-4 shrink-0 text-[var(--color-ok)]" aria-hidden="true" /> {/\.$/.test(job.note) ? job.note : `${job.note}.`}
        </p>
      )}

      {ready.map((part) => (
        <div key={part.id} className="border-t border-[var(--color-rule)] pt-6">
          <Ready part={part} busy={running} assistant={assistant} reload={reload} />
        </div>
      ))}
      {!kit && <Waiting lines={2} />}
      {/* Hidden meanwhile and not gone: what was typed into it is still there if it doesn't work. */}
      {kit && ready.length < kit.parts.length && (
        <div hidden={working} className={ready.length ? "border-t border-[var(--color-rule)] pt-6" : undefined}>
          <SetUp kit={kit} reload={reload} />
        </div>
      )}

      <div className="grid gap-2.5 border-t border-[var(--color-rule)] pt-5">
        <h3 className="text-[13px] text-[var(--color-fg-muted)]">{usable.length ? "Things you can say" : `Then you can say to ${info?.name ?? "your assistant"}`}</h3>
        <ul className={cn("flex flex-wrap", canAsk ? "gap-2" : "gap-x-6 gap-y-1.5")}>
          {(usable.length ? usable : parts).flatMap((part) => PARTS[part].ask).map((words) => (
            <li key={words}>
              {canAsk
                ? <button type="button" disabled={asking.busy} onClick={() => asking.ask(words)} className="rounded-xl border border-[var(--color-border-strong)] px-3 py-1.5 text-left text-[13.5px] transition-colors hover:border-[var(--color-brand)] hover:bg-[var(--color-surface-hover)] disabled:opacity-50">“{words}”</button>
                : <span className="text-[14px]">“{words}”</span>}
            </li>
          ))}
        </ul>
        <Problem text={asking.problem} />
      </div>
    </Card>
  );
}
