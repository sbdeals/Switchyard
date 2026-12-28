"use client";

import { useId } from "react";
import { dayName } from "@/agent/lib/activity/list";

/** One day of a list: its name beside it, or above it where there is no room, always in sight. */
export function DaySection({ at, now, children }: { at: number; now: number; children: React.ReactNode }) {
  const id = useId();
  const { name, date } = dayName(at, now);
  return (
    <section aria-labelledby={id} className="first:[&_li:first-child]:before:hidden lg:grid lg:grid-cols-[8.75rem_minmax(0,1fr)]">
      <h3 id={id} className="sticky top-0 z-10 flex items-baseline gap-2 self-start border-b border-[var(--color-rule)] bg-[var(--color-bg)] py-2.5 max-lg:-mx-5 max-lg:mb-1.5 max-lg:px-5 max-lg:sm:-mx-8 max-lg:sm:px-8 lg:top-5 lg:block lg:border-0 lg:bg-transparent lg:py-0 lg:pt-2.5">
        <span className="display text-xl">{name}</span>
        <span className="text-[13px] text-[var(--color-fg-subtle)] lg:mt-1 lg:block">{date}</span>
      </h3>
      <ol>{children}</ol>
    </section>
  );
}
