"use client";

import Link from "next/link";
import { useLayoutEffect, useRef, useState } from "react";
import { Bell } from "lucide-react";
import { conversationHref, serviceHref } from "@/agent/lib/deeplink";
import type { Approval, Incident } from "@/agent/lib/core/types";
import { ApprovalCard } from "@/agent/components/talk/ApprovalCard";
import { updatedApprovals } from "@/agent/components/talk/conversation-state";
import { useMinute } from "@/agent/components/shell/use-minute";
import { api, problemText } from "@/agent/components/shell/api";
import { useAssistant } from "@/agent/components/shell/assistant";
import { useLive } from "@/agent/components/shell/live";
import { button, Problem, Waiting } from "@/agent/components/shell/panel-ui";
import { aboutProblem, ago } from "@/agent/components/shell/words";
import { toneOf } from "@/agent/components/talk/yard-state";
import { cn } from "@/agent/lib/utils";
import { goOnFrom, KeepPlace } from "./KeepPlace";
import { useLast } from "./use-last";

/** The same as on the front page: what still works, but only until somebody does something, isn't broken. */
const COLORS = {
  ok: "border-[var(--color-ok)]/40 bg-[var(--color-ok-soft)] before:bg-[var(--color-ok)]",
  wait: "border-[var(--color-warn)]/40 bg-[var(--color-warn-soft)] before:bg-[var(--color-warn)]",
  bad: "border-[var(--color-danger)]/45 bg-[var(--color-danger-soft)] before:bg-[var(--color-danger)]",
};

/** How long an answered card still says what came of it. After that it is in the list below. */
const ANSWERED_MS = 12_000;
/** A card that has just appeared can be where somebody was about to click. */
const CALM_MS = 600;

/** What waits for an OK: the same cards as in the conversation. */
export function WaitingForYou() {
  const { info } = useAssistant();
  const { data, problem, load, loading } = useLast<{ approvals: Approval[] }>("/api/agent/approvals", { again: (event) => event.type === "approval" });
  const [answered, setAnswered] = useState<Approval[]>([]);
  const over = useRef(new Set<string>());
  const pointed = useRef(false);
  /** Never while somebody points at the cards: the next one would slide under the finger. */
  const tidy = () => { if (!pointed.current) setAnswered((list) => list.filter(({ id }) => !over.current.has(id))); };
  const note = (approval: Approval) => {
    if (approval.status === "waiting" || over.current.has(approval.id)) return;
    setAnswered((list) => updatedApprovals(list, approval));
    if (approval.status !== "approved") window.setTimeout(() => { over.current.add(approval.id); tidy(); }, ANSWERED_MS);
  };
  useLive((event) => { if (event.type === "approval") note(event.approval); }, () => setAnswered([]), () => {
    if (loading || data?.approvals.length) void load();
  });

  const place = useRef<HTMLElement>(null);

  const waiting = (data?.approvals ?? []).filter(({ id }) => !answered.some((one) => one.id === id));
  // The oldest first: a new card never pushes the others away.
  const cards = [...waiting, ...answered].sort((a, b) => (a.id < b.id ? -1 : 1));
  const moved = useRef(0);
  const look = cards.map(({ id, status }) => `${id} ${status}`).join();
  useLayoutEffect(() => { moved.current = performance.now(); }, [look]);

  const expected = !data && !problem && !!info?.waiting;
  return (
    <KeepPlace>
      {(cards.length > 0 || problem || expected) && (
        <section ref={place} tabIndex={-1} aria-labelledby="waits" className="outline-none">
          <h2 id="waits" className="display mb-3.5 text-2xl" data-place>{waiting.length > 0 || expected ? "Waits for your OK" : "Waited for your OK"}</h2>
          <Problem text={problem} />
          {expected && <Waiting lines={info.waiting} />}
          <ul
            className="grid gap-3"
            onPointerEnter={() => { pointed.current = true; }}
            onPointerLeave={() => { pointed.current = false; tidy(); }}
            onClickCapture={(event) => {
              // `detail` is 0 for the keyboard, which knows what it is on.
              if (event.detail > 0 && performance.now() - moved.current < CALM_MS) { event.preventDefault(); event.stopPropagation(); }
            }}
          >
            {cards.map((approval) => (
              <li key={approval.id} data-place>
                <ApprovalCard approval={approval} onChange={(next) => { goOnFrom(place); note(next); void load(); }} />
                {approval.status === "waiting" && approval.actor.conversationId && <Conversation id={approval.actor.conversationId} />}
              </li>
            ))}
          </ul>
        </section>
      )}
    </KeepPlace>
  );
}

/** What is wrong now, and quietly what the owner said they know about. */
export function WrongNow() {
  const { info } = useAssistant();
  const { data, problem, load } = useLast<{ incidents: Incident[] }>("/api/agent/incidents?all=1", { again: (event) => event.type === "incident" });
  const [failed, setFailed] = useState("");
  const [sending, setSending] = useState("");
  const place = useRef<HTMLElement>(null);
  const now = useMinute();
  const know = async ({ id }: Incident, ignored: boolean) => {
    goOnFrom(place);
    setSending(id);
    try {
      await api(`/api/agent/incidents/${id}`, { method: "PATCH", body: { ignored } });
      setFailed("");
    } catch (error) {
      setFailed(problemText(error));
    }
    await load();
    setSending("");
  };
  const open = (data?.incidents ?? []).filter(({ closedAt }) => !closedAt);
  const wrong = open.filter(({ state }) => state !== "ignored");
  const known = open.filter(({ state }) => state === "ignored");
  const expected = !data && !problem && !!info?.wrong;
  return (
    <KeepPlace>
      {(open.length > 0 || problem || expected) && (
        <section ref={place} tabIndex={-1} aria-label={wrong.length > 0 ? "What is wrong" : "What you know about"} className="outline-none">
          {(wrong.length > 0 || expected) && <h2 className="display mb-3.5 text-2xl" data-place>{wrong.some(({ mended }) => !mended) || expected ? "Wrong right now" : "Mended a moment ago"}</h2>}
          <Problem text={failed || problem} />
          {expected && <Waiting lines={info.wrong} />}
          <ul className="grid gap-3 wrap-anywhere">
            {wrong.map((incident) => (
              <li key={incident.id} data-place className={cn(
                "relative overflow-hidden rounded-2xl border px-4 pb-4 pt-3.5 before:absolute before:inset-y-0 before:left-0 before:w-[3px]",
                COLORS[toneOf(incident, null)],
              )}>
                <div className="flex flex-wrap items-baseline justify-between gap-x-4">
                  <h3 id={incident.id} className="display text-lg">{aboutProblem(incident).title}</h3>
                  <span className="text-xs text-[var(--color-fg-muted)]">{ago(incident.openedAt, now || incident.openedAt)}</span>
                </div>
                <p className="mt-1 text-pretty text-[14px] leading-relaxed text-[var(--color-fg-muted)]">
                  {aboutProblem(incident).detail}{incident.state === "looking" && !incident.mended && ` ${info?.name ?? "Your assistant"} was asked to find out why.`}
                </p>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {incident.conversationId && <Link href={conversationHref(incident.conversationId)} className={button.plain}>Look at the conversation</Link>}
                  {incident.target && <Link href={serviceHref(incident.target.id)} className={button.plain}>Open {incident.target.name}</Link>}
                  {incident.kind === "backup" && <Link href="/agent/settings#backups" className={button.plain}>Open Backups</Link>}
                  {!incident.mended && <button type="button" onClick={() => void know(incident, true)} disabled={sending === incident.id} aria-describedby={incident.id} className={button.plain}>I know, don&apos;t tell me again</button>}
                </div>
              </li>
            ))}
            {known.map((incident) => (
              <li key={incident.id} data-place className="flex flex-wrap items-center gap-x-5 text-[13.5px] text-[var(--color-fg-muted)]">
                <span id={incident.id}>You know about this: {incident.title}</span>
                <button type="button" onClick={() => void know(incident, false)} disabled={sending === incident.id} aria-describedby={incident.id} className={cn(button.quiet, "-mx-2.5")}><Bell className="size-3.5" aria-hidden="true" /> Tell me again</button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </KeepPlace>
  );
}

const Conversation = ({ id }: { id: string }) => (
  <Link href={conversationHref(id)} className="mt-0.5 inline-flex h-8 items-center text-[13px] text-[var(--color-fg-muted)] underline decoration-[var(--color-border-control)] underline-offset-4 hover:text-[var(--color-fg)]">Look at the conversation</Link>
);
