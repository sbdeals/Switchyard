"use client";

import { TriangleAlert, Unplug, X } from "lucide-react";
import { useSyncExternalStore } from "react";
import { awaySince, subscribeReach } from "@/agent/lib/reach";
import { dismissUnheard, getUnheard, subscribeUnheard, type Unheard as Message } from "@/agent/lib/unheard";
import { cn } from "@/agent/lib/utils";

const none: Message[] = [];

/** On every page: that Switchyard can't be reached, and what failed after its form was closed. That stays until somebody has read it. */
export function Unheard() {
  const messages = useSyncExternalStore(subscribeUnheard, getUnheard, () => none);
  const away = useSyncExternalStore(subscribeReach, awaySince, () => null);
  return (
    <>
      {/* What stands on the page is from before, its green lights included. */}
      {away !== null && <div aria-hidden="true" className="pointer-events-none fixed inset-0 z-[85] backdrop-grayscale" />}
      <div className="fixed inset-x-4 top-[max(1rem,env(safe-area-inset-top))] z-[90] mx-auto max-w-md space-y-2">
        {away !== null && (
          <Note icon={<Unplug className="mt-0.5 size-4 shrink-0 text-[var(--color-warn)]" aria-hidden="true" />} className="border-[var(--color-warn)]/50"
            title="No connection to Switchyard"
            text={`What you see here is from ${new Date(away).toLocaleTimeString([], { timeStyle: "short" })}. It goes on by itself when Switchyard is back. If that takes more than a few minutes, restart the computer it runs on.`} />
        )}
        {messages.map(({ id, place, text }) => (
          <Note key={id} icon={<TriangleAlert className="mt-0.5 size-4 shrink-0 text-[var(--color-danger)]" aria-hidden="true" />} className="border-[var(--color-danger)]/40"
            title={`${place}: this didn't work`} text={text}>
            <button type="button" aria-label={`Close the message about ${place}`} onClick={() => dismissUnheard(id)} className="-m-2 grid size-8 shrink-0 place-items-center rounded-lg text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-fg)] max-lg:size-10">
              <X className="size-4" aria-hidden="true" />
            </button>
          </Note>
        ))}
      </div>
    </>
  );
}

function Note({ icon, title, text, className, children }: { icon: React.ReactNode; title: string; text: string; className: string; children?: React.ReactNode }) {
  return (
    <div role="alert" className={cn("flex items-start gap-3 rounded-xl border bg-[var(--color-bg-elevated)] p-4 shadow-2xl", className)}>
      {icon}
      <div className="min-w-0 flex-1 break-words">
        <p className="text-sm font-medium">{title}</p>
        <p className="mt-1 text-xs leading-relaxed text-[var(--color-fg-muted)]">{text}</p>
      </div>
      {children}
    </div>
  );
}
