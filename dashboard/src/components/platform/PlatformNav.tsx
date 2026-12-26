"use client";

import Link from "next/link";
import { destinations, type PlatformPath } from "./destinations";

export function PlatformNav({ path, navigate }: {
  path: PlatformPath;
  navigate?: (action: () => void) => void;
}) {
  return (
    <nav aria-label="Switchyard" className="mb-6 flex flex-wrap gap-1 border-b border-border-strong pb-3 sm:pr-48">
      {Object.entries(destinations).map(([href, { label, icon: Icon }]) => (
        <Link
          key={href}
          href={href}
          prefetch={false}
          aria-current={path === href ? "page" : undefined}
          onNavigate={event => {
            event.preventDefault();
            if (path === href) return;
            // Also honor beforeunload guards on tool pages with unsaved drafts.
            const open = () => window.location.assign(href);
            if (navigate) navigate(open);
            else open();
          }}
          className="inline-flex min-h-10 items-center gap-2 rounded-lg px-3 text-sm font-medium text-fg-muted hover:bg-surface-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet aria-[current=page]:bg-surface aria-[current=page]:text-fg aria-[current=page]:underline aria-[current=page]:decoration-violet aria-[current=page]:underline-offset-4"
        >
          <Icon aria-hidden="true" className="size-4" />
          {label}
        </Link>
      ))}
    </nav>
  );
}
