"use client";

import { ErrorPanel } from "@/agent/components/ErrorPanel";
import { NotesTrouble } from "@/agent/components/NotesTrouble";
import { OTHER_PAGE_MESSAGE } from "@/agent/lib/action-call";
import type { Trouble } from "@/agent/lib/core/db";

export default function ErrorPage({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  // Thrown by whatever asked them (lib/core/db.ts), after the frame of the page was there already.
  const [, notes] = /^notes-(damaged|unwritable|newer)$/.exec(error.digest ?? "") ?? [];
  if (notes) return <NotesTrouble trouble={notes as Trouble} />;
  // Other messages can contain private details.
  const message = error.message === OTHER_PAGE_MESSAGE ? error.message : undefined;
  return (
    <ErrorPanel message={message} reference={error.digest}>
      <button
        type="button"
        onClick={() => retry()}
        className="rounded-lg bg-[var(--color-brand-strong)] px-4 py-2 text-sm font-medium text-white hover:bg-[var(--color-brand-deep)]"
      >
        Try again
      </button>
    </ErrorPanel>
  );
}
