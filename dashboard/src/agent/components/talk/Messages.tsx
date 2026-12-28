"use client";

import { memo } from "react";
import Link from "next/link";
import { BellRing, RotateCcw, TriangleAlert, Volume2 } from "lucide-react";
import type { Approval, Message } from "@/agent/lib/core/types";
import { Linked } from "@/agent/components/shell/Linked";
import { useMinute } from "@/agent/components/shell/use-minute";
import { cn } from "@/agent/lib/utils";
import { ApprovalCard } from "./ApprovalCard";
import { OwnWords } from "./attach";
import { settled, stillThinking } from "./conversation-state";
import { Prose } from "./Prose";
import { Steps } from "./Steps";

export const MessageView = memo(function MessageView({ message, approvals, onApproval, onRetry, onSay, onStopHelper, note, pages }: {
  message: Message;
  approvals: ReadonlyMap<string, Approval>;
  onApproval: (approval: Approval) => void;
  /** Ask the same again. Only for the last answer. */
  onRetry?: () => void;
  onSay?: (text: string) => void;
  onStopHelper: (helper: string) => void;
  /** Why there is no answer yet, if that is known. */
  note?: string;
  pages?: ReadonlyMap<string, string>;
}) {
  if (message.role === "owner") {
    return (
      <div className="flex justify-end">
        <p className="max-w-[82%] whitespace-pre-wrap break-words rounded-[18px] rounded-br-md border border-[var(--color-mine-border)] bg-[var(--color-mine)] px-4 py-2.5 text-[15px] leading-relaxed">
          <OwnWords text={message.content} />
        </p>
      </div>
    );
  }
  if (message.role === "event") {
    return (
      <div className="flex items-start gap-2.5 rounded-xl border border-dashed border-[var(--color-border-strong)] px-3.5 py-2.5 text-[13.5px] text-[var(--color-fg-muted)]">
        <BellRing className="mt-0.5 size-4 shrink-0 text-[var(--color-warn)]" aria-hidden="true" />
        <p className="whitespace-pre-wrap break-words"><span className="sr-only">Switchyard noticed: </span>{message.content}</p>
      </div>
    );
  }
  // Something happened, and it had nothing to add.
  if (message.status === "done" && !message.content && message.steps.length === 0) return null;
  const cards = [...new Set(message.steps.map((step) => step.approvalId).filter((id) => id !== undefined))]
    .map((id) => approvals.get(id))
    .filter((approval) => approval !== undefined);
  const writing = message.status === "streaming";
  return (
    <article className="group max-w-[94%]" aria-busy={writing}>
      <Steps steps={message.steps.map((step) => settled(step, approvals))} finished={!writing} onStop={onStopHelper} pages={pages} />
      {message.content ? <Prose text={message.content} />
        : writing && !message.steps.some(({ state }) => state === "running" || state === "waiting") ? <Thinking message={message} note={note} /> : null}
      {cards.length > 0 && (
        <div className="mt-3 grid gap-2.5">
          {cards.map((approval) => <ApprovalCard key={approval.id} approval={approval} onChange={onApproval} />)}
        </div>
      )}
      {message.problem && (
        <p className="mt-2.5 flex items-start gap-2 text-[13.5px] text-[var(--color-fg-muted)]">
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-[var(--color-warn)]" aria-hidden="true" />
          <span><Linked text={message.problem} /></span>
        </p>
      )}
      {message.status === "stopped" && !message.problem && <p className="mt-2.5 text-[13.5px] text-[var(--color-fg-muted)]">Stopped</p>}
      {!writing && (onRetry || (onSay && message.content)) && (
        <div className={cn("mt-2 flex gap-1", !message.problem && "opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 max-lg:opacity-100 [@media(hover:none)]:opacity-100")}>
          {onSay && message.content && (
            <button type="button" onClick={() => onSay(message.content)} className={quiet}><Volume2 className="size-3.5" aria-hidden="true" /> Read aloud</button>
          )}
          {onRetry && <button type="button" onClick={onRetry} className={quiet}><RotateCcw className="size-3.5" aria-hidden="true" /> Try again</button>}
        </div>
      )}
    </article>
  );
});

const quiet = "inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs text-[var(--color-fg-subtle)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-fg)]";

function Thinking({ message, note }: { message: Message; note?: string }) {
  const { text, long } = stillThinking(message, useMinute());
  return (
    <div className="grid gap-1.5">
      <p className="flex items-center gap-2 text-[15px] text-[var(--color-fg-subtle)]">
        <span className="flex gap-1" aria-hidden="true">
          {[0, 1, 2].map((i) => <span key={i} className="size-1.5 animate-pulse rounded-full bg-current" style={{ animationDelay: `${i * 180}ms` }} />)}
        </span>
        {text}
      </p>
      {(note || long) && (
        <p className="max-w-[34rem] text-[13.5px] leading-relaxed text-[var(--color-fg-muted)]">
          {/* The engine asks again by itself. */}
          <Linked text={note ? note.replace(/ Try again in a (while|minute)\.$/, " It is asked again.") : "Not a word has come back yet."} />
          {long && <> You can wait, stop it with the square below, or <Link href="/agent/brain" className="text-[var(--color-fg)] underline underline-offset-2">choose another brain</Link>.</>}
        </p>
      )}
    </div>
  );
}
