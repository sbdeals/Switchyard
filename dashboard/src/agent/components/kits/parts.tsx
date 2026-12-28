"use client";

import { Fragment, useState } from "react";
import { useRouter } from "next/navigation";
import { Check, Clapperboard, Copy, FileText, Lamp, MessageCircle, type LucideIcon } from "lucide-react";
import { conversationHref } from "@/agent/lib/deeplink";
import type { Conversation } from "@/agent/lib/core/types";
import { PARTS, type PartId } from "@/agent/lib/kits/catalogue";
import { api } from "@/agent/components/shell/api";
import { copyText } from "@/agent/components/shell/copy";
import { button, Problem } from "@/agent/components/shell/panel-ui";
import { Choice } from "@/agent/components/settings/Section";
import { cn } from "@/agent/lib/utils";
import { useAct } from "./use-act";

const ICONS: Record<PartId, LucideIcon> = { films: Clapperboard, lights: Lamp, papers: FileText };

export function PartIcon({ part, lit }: { part: PartId; lit?: boolean }) {
  const Icon = ICONS[part];
  return (
    <span className={cn("grid size-10 shrink-0 place-items-center rounded-xl", lit ? "bg-[var(--color-brand)]/12 text-[var(--color-brand)]" : "bg-[var(--color-surface-hover)] text-[var(--color-fg-muted)]")}>
      <Icon className="size-5" aria-hidden="true" />
    </span>
  );
}

/** Begins a conversation with this sentence, and goes there. */
export function useAsk() {
  const router = useRouter();
  const { busy, problem, act } = useAct();
  const ask = (text: string) => void act(async () => {
    const { conversation } = await api<{ conversation: Conversation }>("/api/agent/conversations/send", { body: { conversationId: null, text, source: "chat" } });
    router.push(conversationHref(conversation.id));
  });
  return { busy, problem, ask };
}

export function Ask({ name, text }: { name: string; text: string }) {
  const { busy, problem, ask } = useAsk();
  return (
    <>
      <button type="button" disabled={busy} onClick={() => ask(text)} className={button.plain}>
        <MessageCircle className="size-3.5" aria-hidden="true" /> Ask {name} about it
      </button>
      {problem && <div className="basis-full"><Problem text={problem} /></div>}
    </>
  );
}

/** Something to type somewhere else, with a button that takes it along. */
export function ToCopy({ label, value, large }: { label: string; value: string; large?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <code className={cn("min-w-0 rounded-lg bg-[var(--color-code-bg)] px-2.5 py-1 font-mono", large ? "text-[17px] [overflow-wrap:anywhere] sm:text-[19px]" : "break-all text-[13px]")}>
        {/* On a phone, an address breaks after "http://" and not in the middle of a number that has to be typed. */}
        {value.split(/(?<=\/\/)/).map((piece, i) => <Fragment key={i}>{i > 0 && <wbr />}{piece}</Fragment>)}
      </code>
      <button
        type="button" title={copied ? "Copied" : `Copy ${label}`} className={button.quiet}
        onClick={() => void copyText(value).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 2000); }, () => {})}
      >
        {copied ? <Check className="size-3.5 text-[var(--color-ok)]" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
        <span className="sr-only" aria-live="polite">{copied ? "Copied" : `Copy ${label}`}</span>
      </button>
    </span>
  );
}

const INSIDE: Record<PartId, { keep: string; lose: string }> = {
  films: {
    keep: "The films you put in here, the accounts and what you have watched stay on this computer. Set it up again and it goes on with them.",
    lose: "The films you put in here, the accounts and what you have watched. Nobody can bring them back. Your own folders stay as they are.",
  },
  lights: {
    keep: "Your lamps, rooms and settings stay on this computer. Set it up again and it goes on with them.",
    lose: "Your lamps, rooms and settings. Nobody can bring them back. The lamps themselves still work with their own switches and apps.",
  },
  papers: {
    keep: "All your papers stay on this computer. Set it up again and it goes on with them.",
    lose: "All your papers and how they are filed. Nobody can bring them back.",
  },
};

/** Takes a part off again, with what is in it or without. */
export function TakeOff({ part, reload }: { part: PartId; reload: () => Promise<void> }) {
  const { kit, app } = PARTS[part];
  const [what, setWhat] = useState<"keep" | "lose">("keep");
  const { busy, problem, act } = useAct();
  return (
    <div className="grid gap-3">
      <Choice
        label={`What happens to what is in ${app}?`} name={`off-${part}`} value={what} disabled={busy} onChange={setWhat}
        options={[
          { value: "keep", title: "Keep what is in it", line: INSIDE[part].keep },
          { value: "lose", title: "Delete everything in it for good", line: INSIDE[part].lose },
        ]}
      />
      <Problem text={problem} />
      <div>
        <button
          type="button" disabled={busy} className={cn(button.plain, "border-[var(--color-danger)]/50 text-[var(--color-danger)] hover:bg-[var(--color-danger-soft)]")}
          onClick={() => void act(async () => { await api(`/api/agent/kits/${kit}`, { method: "DELETE", body: { parts: [part], data: what === "lose" } }); await reload(); })}
        >
          {what === "keep" ? `Take ${app} off` : `Take ${app} off and delete everything in it`}
        </button>
      </div>
    </div>
  );
}
