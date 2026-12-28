"use client";

import Link from "next/link";
import { useState } from "react";
import { CalendarClock, Play, Trash2 } from "lucide-react";
import { conversationHref } from "@/agent/lib/deeplink";
import type { Schedule, Schedules } from "@/agent/lib/assistant/types";
import { ruleWords } from "@/agent/lib/assistant/when";
import { api, problemText } from "@/agent/components/shell/api";
import { button, PanelBody, Problem, Switch, Waiting } from "@/agent/components/shell/panel-ui";
import { useLoad } from "@/agent/components/shell/use-load";
import { useMinute } from "@/agent/components/shell/use-minute";
import { ago, clock, nextTimeText } from "@/agent/components/shell/words";

const PATH = "/api/agent/assistant/schedules";
const IDEAS = ["Every morning at 8, tell me if everything is fine", "Every Sunday at 9, look whether the copies worked", "Every Friday at 5 pm, sum up what you did this week"];

/** What it does by itself, and when. */
export function SchedulePanel({ name, onAsk }: { name: string; onAsk: (text: string) => void }) {
  const { data, problem, setData, load } = useLoad<Schedules>(PATH, {
    again: (event) => (event.type === "settings" && event.area === "schedules") || (event.type === "message" && event.message.role === "assistant" && event.message.status !== "streaming"),
  });
  const [failed, setFailed] = useState("");
  const now = useMinute();
  const change = async (work: () => Promise<Schedules>) => {
    setFailed("");
    try {
      setData(await work());
    } catch (error) {
      setFailed(problemText(error));
      void load();
    }
  };
  const pathOf = (schedule: Schedule) => `${PATH}/${encodeURIComponent(schedule.id)}`;
  return (
    <PanelBody title={`What ${name} does by itself`} line="Tell it in the conversation what to do and when. The same rules hold: what needs your OK still waits for it.">
      <Problem text={failed || problem} />
      {!data && !problem ? <Waiting /> : data && (
        <>
          {data.schedules.length > 0 && (
            <ul className="grid gap-2">
              {data.schedules.map((schedule) => (
                <li key={schedule.id} className="rounded-xl border border-[var(--color-rule)] bg-[var(--color-surface)]/60 p-3.5">
                  <div className="flex items-start gap-3">
                    <CalendarClock className="mt-0.5 size-4 shrink-0 text-[var(--color-brand)]" aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                      <p className="text-[14.5px] font-medium leading-snug">{schedule.title}</p>
                      <p className="mt-0.5 text-[13px] text-[var(--color-fg-muted)]">
                        {ruleWords(schedule.rule, clock)}{!schedule.on ? " · switched off" : schedule.nextAt && now ? ` · next ${nextTimeText(schedule.nextAt, now, data.timezone)}` : ""}
                      </p>
                      <p className="mt-1.5 line-clamp-3 break-words text-[13px] leading-relaxed text-[var(--color-fg-subtle)]">{schedule.prompt}</p>
                    </div>
                    <Switch on={schedule.on} label={schedule.title} onChange={(on) => void change(() => api(pathOf(schedule), { method: "PATCH", body: { on } }))} />
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-1 pl-4.5">
                    <button type="button" onClick={() => void change(() => api(`${pathOf(schedule)}/run`, { method: "POST" }))} className={button.quiet}><Play className="size-3.5" aria-hidden="true" /> Do it now</button>
                    <button type="button" onClick={() => void change(() => api(pathOf(schedule), { method: "DELETE" }))} className={button.danger}><Trash2 className="size-3.5" aria-hidden="true" /> Remove</button>
                    {schedule.lastAt !== null && now > 0 && (
                      <p className="ml-auto text-xs text-[var(--color-fg-subtle)]">
                        {schedule.lastOk === null ? "At it now" : `${schedule.lastOk ? "Done" : "Didn't work"} ${ago(schedule.lastAt, now)}`}
                        {schedule.conversationId && <> · <Link href={conversationHref(schedule.conversationId)} className="text-[var(--color-fg-muted)] underline underline-offset-2 hover:text-[var(--color-fg)]">Read it</Link></>}
                      </p>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          <div>
            <p className="mb-2 text-[13px] text-[var(--color-fg-muted)]">{data.schedules.length ? "Something else?" : "For example:"}</p>
            <div className="flex flex-wrap gap-2">
              {IDEAS.map((idea) => <button key={idea} type="button" onClick={() => onAsk(idea)} className={button.plain}>{idea}</button>)}
            </div>
          </div>
        </>
      )}
    </PanelBody>
  );
}
