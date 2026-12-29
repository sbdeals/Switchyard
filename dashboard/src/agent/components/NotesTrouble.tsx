"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { TriangleAlert } from "lucide-react";
import { BY_HAND } from "@/agent/lib/backup/by-hand";
import type { NotesAnswer } from "@/agent/lib/backup/types";
import type { Trouble } from "@/agent/lib/core/db";
import { copyTime } from "@/agent/components/settings/backup-words";
import { CopyButton } from "@/agent/components/service/primitives";
import { api, problemText } from "@/agent/components/shell/api";
import { button, Problem } from "@/agent/components/shell/panel-ui";
import { useLoad } from "@/agent/components/shell/use-load";
import { useMinute } from "@/agent/components/shell/use-minute";

const PATH = "/api/agent/backups/notes";
/** Switchyard looks again by itself, and begins with new ones if there are none. With this ending, no copy tries to open them as a database. */
const BEGIN_ANEW = "docker exec switchyard sh -c 'cd /app/data && for file in switchyard.db*; do mv $file $file.damaged-$(date +%s); done'";

const WORDS: Record<Trouble, { title: string; text: string; hint?: string }> = {
  damaged: {
    title: "Switchyard can't read its own notes",
    text: "The file with your conversations, settings, keys and activity is damaged. Your apps keep running, but the assistant and backups are paused until the notes are restored.",
  },
  unwritable: {
    title: "Switchyard can't save its notes",
    text: "The disk that holds the notes is full or has a problem. This may affect your apps, too. The assistant and backups are paused until Switchyard can save its notes again.",
    hint: "Make room on that disk, or start the computer again. If neither helps, the disk may be about to fail: then bring the folder with your copies to safety first. This page goes on by itself when all is well.",
  },
  newer: {
    title: "Switchyard is older than its own notes",
    text: "A newer version of Switchyard wrote these notes. Update Switchyard to use the assistant and resume backups.",
    hint: "Type npx switchyard-cli@latest up in a terminal on the computer Switchyard runs on, on Linux with sudo in front.",
  },
};

/** Instead of every page, as long as Switchyard can't use its own notes. */
export function NotesTrouble({ trouble }: { trouble: Trouble }) {
  const minute = useMinute();
  const [asked, setAsked] = useState(false);
  const [failed, setFailed] = useState("");
  const { data, problem, load } = useLoad<NotesAnswer>(PATH, { every: asked ? 2_000 : 10_000 });
  const well = data?.trouble === null;
  // With all of its frame, which this page doesn't have.
  useEffect(() => { if (well) window.location.reload(); }, [well]);
  const now = data?.trouble ?? trouble;
  const { title, text, hint } = WORDS[now];
  const { owner = false, copy = null, why = "" } = data ?? {};
  const busy = data?.busy || (asked && !why && !failed ? "Switchyard's own notes are being put back." : "");

  const putBack = async () => {
    setAsked(true);
    setFailed("");
    try {
      await api(PATH, { body: { copy: copy?.id } });
      await load();
    } catch (error) {
      setFailed(problemText(error));
    }
  };

  return (
    <main className="mx-auto max-w-xl px-5 py-[max(3rem,12vh)]">
      <div className="rounded-2xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] p-6 sm:p-8">
        <TriangleAlert aria-hidden="true" className="mb-4 size-8 text-[var(--color-warn)]" />
        <h1 className="display text-2xl leading-tight">{title}</h1>
        <p className="mt-3 text-sm leading-relaxed text-[var(--color-fg-muted)]">{text}</p>
        {hint && <p className="mt-3 text-sm leading-relaxed">{hint}</p>}
        {now === "damaged" && (busy ? (
          <p role="status" className="mt-5 text-sm leading-relaxed">{busy} This page goes on by itself when that is done.</p>
        ) : (
          <div className="mt-5 grid gap-4 text-sm leading-relaxed">
            <Problem text={failed || why || problem} />
            {!data ? !problem && <p role="status" className="text-[var(--color-fg-muted)]">Looking for your copies…</p>
              : !owner ? <p>Only an owner can bring them back. Tell them about this page.</p>
                : copy ? (
                  <>
                    <p>They can come back from the copy of {copyTime(copy.at, minute, Intl.DateTimeFormat().resolvedOptions().timeZone)}. What was written down since then is gone. Nothing happens to your apps, and the damaged file is kept.</p>
                    <div><button type="button" onClick={() => void putBack()} className={button.strong}>Put the notes back</button></div>
                  </>
                ) : !why && <Anew />}
          </div>
        ))}
        {now === "damaged" && problem && !busy && (
          <p className="mt-4 text-[13px] leading-relaxed text-[var(--color-fg-muted)]">
            If it stays like this, you can put everything back from a copy in a terminal. <a href={BY_HAND} target="_blank" rel="noreferrer" className="font-medium text-[var(--color-brand)] underline underline-offset-2">How to do that</a>
          </p>
        )}
        <Link href="/?workspace=1" prefetch={false} className="mt-5 inline-block text-sm font-medium text-[var(--color-brand)] underline underline-offset-2">
          Open legacy Workspace
        </Link>
      </div>
    </main>
  );
}

function Anew() {
  return (
    <div className="grid gap-2">
      <p>There is no copy in which they are good. To begin with empty ones, type this in a terminal on the computer Switchyard runs on, on Linux with sudo in front. The damaged ones are kept.</p>
      <div className="flex items-start gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2">
        <code className="min-w-0 flex-1 break-words font-mono text-[12px]">{BEGIN_ANEW}</code>
        <CopyButton text={BEGIN_ANEW} />
      </div>
    </div>
  );
}
