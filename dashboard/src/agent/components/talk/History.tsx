"use client";

import { useState } from "react";
import { AudioLines, BellRing, CalendarClock, MessageCircle, SquarePen, Trash2, X } from "lucide-react";
import type { Conversation, ConversationSource } from "@/agent/lib/core/types";
import { api, problemText } from "@/agent/components/shell/api";
import { cn } from "@/agent/lib/utils";
import { button, Problem, Waiting } from "@/agent/components/shell/panel-ui";
import { useMinute } from "@/agent/components/shell/use-minute";
import { useLoad } from "@/agent/components/shell/use-load";
import { useDialogFocus } from "@/agent/components/use-focus-trap";
import { ago } from "@/agent/components/shell/words";

const ICON: Record<ConversationSource, typeof MessageCircle> = { chat: MessageCircle, voice: AudioLines, schedule: CalendarClock, alert: BellRing };
const PAGE = 100;
const LABEL: Record<ConversationSource, string> = { chat: "", voice: "By voice", schedule: "On schedule", alert: "Something happened" };

/** Earlier conversations, sliding in over the current one. */
export function History({ name, current, onPick, onClose }: { name: string; current: string | null; onPick: (id: string | null) => void; onClose: () => void }) {
  const [limit, setLimit] = useState(PAGE);
  const { data, problem, loading, load } = useLoad<{ conversations: (Conversation & { noteCount: number })[]; more: boolean }>(`/api/agent/conversations?limit=${limit}`, {
    again: (event) => event.type === "conversation" || (event.type === "settings" && event.area === "memory"),
  });
  const getting = loading && data !== null && data.conversations.length <= limit - PAGE;
  const [failed, setFailed] = useState("");
  const [asking, setAsking] = useState<string | null>(null);
  const [keepMemories, setKeepMemories] = useState(false);
  /** The one that was kept: its bin gets the focus back. */
  const [kept, setKept] = useState<string | null>(null);
  const keep = () => { setKept(asking); setAsking(null); };
  const panel = useDialogFocus<HTMLDivElement>(() => { if (asking) keep(); else onClose(); });
  const now = useMinute();
  const remove = async (conversation: Conversation) => {
    setAsking(null);
    setFailed("");
    try {
      await api(`/api/agent/conversations/${conversation.id}`, { method: "DELETE", body: { keepMemories } });
      if (conversation.id === current) onPick(null);
      await load();
    } catch (error) {
      setFailed(problemText(error));
    }
  };
  return (
    <div className="absolute inset-0 z-30 flex">
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label="Earlier conversations"
        className="flex w-[min(22rem,88%)] flex-col border-r border-[var(--color-rule)] bg-[var(--color-bg-elevated)] shadow-[24px_0_60px_-30px_var(--color-shadow)] outline-none"
      >
        <div className="flex items-center justify-between px-4 pb-2 pt-4">
          <h2 className="display text-xl">Conversations</h2>
          <button type="button" onClick={onClose} title="Close" className={button.quiet}><X className="size-4" aria-hidden="true" /><span className="sr-only">Close</span></button>
        </div>
        <div className="px-3 pb-2">
          <button type="button" onClick={() => onPick(null)} className={cn(button.plain, "w-full")}><SquarePen className="size-4" aria-hidden="true" /> Start a new one</button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">
          <Problem text={failed || problem} />
          {!data && !problem && <Waiting lines={5} />}
          <ul className="grid grid-cols-1 gap-0.5">
            {data?.conversations.map((conversation, index) => {
              const Icon = ICON[conversation.source];
              // The harmless answer has the focus, and lies where the bin was: whoever clicks twice deletes nothing.
              if (asking === conversation.id) return (
                <li key={`${conversation.id}?`} role="group" aria-label={`Delete “${conversation.title}” for good?`} className="rounded-xl bg-[var(--color-danger-soft)] py-2 pl-2.5 pr-1">
                  <div className="flex items-center gap-1">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[14px]">{conversation.title}</span>
                      <span className="block text-xs text-[var(--color-fg-muted)]">Delete it for good?</span>
                    </span>
                    <button type="button" onClick={() => void remove(conversation)} className={button.danger}>Delete</button>
                    <button type="button" autoFocus onClick={keep} className={button.quiet}>Keep it</button>
                  </div>
                  <p className="pr-1.5 pt-1 text-xs text-[var(--color-fg-muted)]">
                    This deletes the conversation and its attachments. {conversation.noteCount > 0
                      ? keepMemories ? "Linked notes stay in Memory." : `It also deletes ${conversation.noteCount} linked ${conversation.noteCount === 1 ? "note" : "notes"}.`
                      : "No notes are linked to this conversation."}
                  </p>
                  {conversation.noteCount > 0 && <label className="mt-2 flex items-start gap-2 pr-1.5 text-xs">
                    <input type="checkbox" checked={keepMemories} onChange={(event) => setKeepMemories(event.target.checked)} />
                    Keep this conversation’s saved notes in {name}’s Memory
                  </label>}
                </li>
              );
              return (
                <li key={conversation.id} className={cn("group flex items-center rounded-xl", conversation.id === current ? "bg-[var(--color-surface-hover)]" : "hover:bg-[var(--color-surface)]")}>
                  {/* The first of the older ones gets the focus: whoever asked for them goes on there. */}
                  <button type="button" autoFocus={limit > PAGE && index === limit - PAGE} onClick={() => onPick(conversation.id)} aria-current={conversation.id === current ? "true" : undefined} className="flex min-w-0 flex-1 items-center gap-2.5 px-2.5 py-2 text-left">
                    <Icon className="size-4 shrink-0 text-[var(--color-fg-subtle)]" aria-hidden="true" />
                    <span className="min-w-0">
                      <span className="block truncate text-[14px]">{conversation.title}</span>
                      <span className="block text-xs text-[var(--color-fg-subtle)]">{LABEL[conversation.source] ? `${LABEL[conversation.source]} · ` : ""}{ago(conversation.updatedAt, now || conversation.updatedAt)}</span>
                    </span>
                  </button>
                  <button type="button" autoFocus={kept === conversation.id} onClick={() => { setKeepMemories(false); setAsking(conversation.id); }} title="Delete this conversation" className={cn(button.danger, "mr-1 opacity-0 focus:opacity-100 group-hover:opacity-100 max-lg:opacity-100")}>
                    <Trash2 className="size-3.5" aria-hidden="true" /><span className="sr-only">Delete “{conversation.title}”</span>
                  </button>
                </li>
              );
            })}
          </ul>
          {data?.more && <button type="button" onClick={() => { if (!getting) setLimit(limit + PAGE); }} aria-disabled={getting || undefined} className={cn(button.quiet, "mt-1 w-full aria-disabled:opacity-50")}>{getting ? "Getting older ones…" : "Show older ones"}</button>}
          {data?.conversations.length === 0 && <p className="px-2 py-3 text-sm text-[var(--color-fg-subtle)]">None yet.</p>}
        </div>
      </div>
      <button type="button" aria-label="Close" onClick={onClose} className="flex-1 bg-[var(--color-bg)]/55 backdrop-blur-[2px]" />
    </div>
  );
}
