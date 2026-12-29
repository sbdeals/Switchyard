"use client";

import Link from "next/link";
import { Smartphone } from "lucide-react";
import type { News } from "@/agent/lib/watch-types";
import { useLoad } from "@/agent/components/shell/use-load";

/** Whoever counts on being told has to know that without a channel nothing leaves this page. */
export function OnlyHere() {
  const { data } = useLoad<News>("/api/agent/news");
  if (!data || (!data.off && data.names.length > 0)) return null;
  return (
    <p className="flex max-w-xs items-start gap-2 text-[13px] leading-relaxed text-[var(--color-fg-muted)]">
      <Smartphone className="mt-0.5 size-4 shrink-0 text-[var(--color-fg-subtle)]" aria-hidden="true" />
      <span>What breaks is told only here. <Link href="/agent/settings#messages" className="text-[var(--color-fg)] underline underline-offset-[3px]">Get it on your phone, too</Link></span>
    </p>
  );
}
