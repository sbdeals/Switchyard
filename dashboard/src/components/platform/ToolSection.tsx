"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { useDensity } from "./Density";
import { cn } from "@/lib/utils";

// Mount once so a change of density never discards a draft. Recheck the hash
// on mount because some sections only exist after an authorized async read.
export function ToolSection({ id, title, advanced = false, className, alternateIds, children }: {
  id: string;
  title: string;
  advanced?: boolean;
  alternateIds?: readonly string[];
  className?: string;
  children: ReactNode;
}) {
  const { mode } = useDensity();
  const target = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = target.current;
    if (!node) return;
    function jump() {
      if (!node || (location.hash !== "#" + id && !alternateIds?.includes(location.hash.slice(1)))) return;
      // A section such as Website releases can itself be inside Advanced.
      for (let parent = node.closest("details"); parent; parent = parent.parentElement?.closest("details") ?? null) {
        parent.open = true;
      }
      const details = node.querySelector<HTMLDetailsElement>(":scope > details");
      if (details) details.open = true;
      node.focus({ preventScroll: true });
      node.scrollIntoView({ block: "start" });
    }
    jump();
    window.addEventListener("hashchange", jump);
    return () => window.removeEventListener("hashchange", jump);
  }, [id, alternateIds]);
  return (
    <div id={id} ref={target} tabIndex={-1} aria-label={title} role="region"
      className={cn("min-w-0 scroll-mt-4 rounded-xl focus-visible:outline-2 focus-visible:outline-violet", className)}>
      {advanced ? (
        <details open={mode === "pro"} className="group">
          <summary className="rounded-lg border border-border-strong bg-surface px-4 py-3 text-sm font-medium text-fg-muted hover:text-fg group-open:mb-3">
            {title}
          </summary>
          {children}
        </details>
      ) : children}
    </div>
  );
}
