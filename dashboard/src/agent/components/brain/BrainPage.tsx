"use client";

import { useState } from "react";
import type { BrainInfo } from "@/agent/lib/models/types";
import { api } from "@/agent/components/shell/api";
import { Page } from "@/agent/components/shell/Page";
import { button, field, Problem, Switch } from "@/agent/components/shell/panel-ui";
import { Row, Section } from "@/agent/components/settings/Section";
import { cn } from "@/agent/lib/utils";
import { BrainPicker } from "./BrainPicker";
import { ModelSettings } from "./ModelSettings";
import { Bar, Lamp, Spinner } from "./parts";
import { useAct, useBrain } from "./use-brain";
import { limitFrom, money, spent } from "./words";

const PATH = "/api/agent/brain";
type Change = (what: string, body: object) => Promise<boolean>;
interface Props { brain: BrainInfo; change: Change; busy: string; failed: (what: string) => string }

export function BrainPage() {
  const access = useBrain();
  const { busy, act, failed } = useAct(access.reload);
  const change: Change = (what, body) => act(what, () => api(PATH, { method: "PATCH", body }));
  const { brain } = access;
  return (
    <Page title="Brain" line="What your assistant thinks with. Change it whenever you like: its memory stays." wide>
      {brain && <Now {...{ brain, change, busy, failed }} />}
      {brain?.active?.options && (
        <ModelSettings key={brain.active.key} active={brain.active} busy={busy !== ""} problem={failed("options")}
          save={(options) => change("options", { options })} />
      )}
      <BrainPicker access={access} />
      {brain && <Month {...{ brain, change, busy, failed }} />}
    </Page>
  );
}

/** What is true right now, in one line. */
function Now({ brain: { state, leaves, private: closed, otherwise, active, ways }, change, busy, failed }: Props) {
  const here = ways.some(({ kind, model, models }) => kind === "local" && models.some(({ id, installed }) => installed && id === model));
  return (
    <section aria-label="Right now" className="grid items-start gap-x-14 gap-y-6 lg:grid-cols-[minmax(0,1fr)_21rem]">
      <div>
        <div className="flex gap-4">
          <Lamp stage={state.stage} className="ml-1 mt-[11px] sm:mt-[13px]" />
          <p className="display min-w-0 max-w-[40rem] text-[24px] leading-[1.22] sm:text-[29px]">
            {state.text} <span className="text-[var(--color-fg-muted)]">{leaves}</span>
          </p>
        </div>
        {/* Only what changes is read out, not every second that passes. */}
        <p role="status" className="sr-only">{state.text.split(":")[0]}</p>
        {state.progress !== null && <div className="ml-8 mt-4 max-w-sm"><Bar share={state.progress} label={state.text.split(":")[0]} /></div>}
        {here && (state.stage === "memory" || state.stage === "gone") && (
          <button type="button" disabled={busy !== ""} onClick={() => void change("wake", { wake: true })} className={cn(button.strong, "ml-8 mt-4")}>{busy === "wake" ? <Spinner>Waking it up</Spinner> : "Wake it up"}</button>
        )}
        <Problem text={failed("wake")} />
      </div>
      <div className="flex items-start justify-between gap-4 lg:pt-1.5">
        <div className="min-w-0">
          <p className="text-[14.5px] font-medium">Private mode</p>
          <p className="mt-0.5 text-[13.5px] leading-relaxed text-[var(--color-fg-muted)]">{privacy(closed, otherwise, active)}</p>
          <Problem text={failed("private")} />
        </div>
        <Switch on={closed} label="Private mode" disabled={busy !== ""} onChange={(on) => void change("private", { private: on })} />
      </div>
    </section>
  );
}

function privacy(closed: boolean, otherwise: string | null, active: BrainInfo["active"]): string {
  if (closed && active?.peerId) return `Only ${active.label} may answer. Cloud calls are off.`;
  const rule = "Only a model on this computer may answer.";
  if (closed) return otherwise && otherwise !== active?.label ? `${rule} When you switch this off, ${otherwise} answers again.` : rule;
  if (!active || active.local) return `${rule} The way out stays closed until you switch this off.`;
  return otherwise ? `${rule} ${otherwise} takes over.` : `${rule} There is none yet, so nobody would answer until you choose one.`;
}

function Month({ brain: { month: { cost, unpriced, by }, monthlyLimit, active }, change, busy, failed }: Props) {
  const asked = by.reduce((sum, { questions }) => sum + questions, 0);
  return (
    <Section title="This month" line="Who was asked, and what it cost you.">
      <Row title={<span className="display text-[30px] leading-none">{big(spent({ cost, unpriced }))}</span>} line={asked === 0 ? "Nobody was asked yet." : `${asked.toLocaleString("en-US")} question${asked === 1 ? "" : "s"}${monthlyLimit ? `, and you stop at ${money(monthlyLimit)}` : ""}. Your assistant often asks several times for one thing you want.`}>
        {(monthlyLimit !== null || by.length > 0) && (
          <>
            {monthlyLimit !== null && <Bar share={cost / monthlyLimit} label={`${money(cost)} of ${money(monthlyLimit)}`} />}
            {by.length > 0 && (
              <ul className={cn("grid gap-2 text-[13.5px]", monthlyLimit !== null && "mt-4")}>
                {by.map(({ brain, name, questions, cost: one }) => (
                  <li key={name} className="grid grid-cols-[minmax(0,1fr)_auto_6.5rem] items-baseline gap-3">
                    <span className="min-w-0 break-words">{name}</span>
                    <span className="tabular-nums text-[var(--color-fg-muted)]">{questions.toLocaleString("en-US")}<span className="sr-only"> questions</span></span>
                    <span className="text-right tabular-nums">{brain === "local" ? "free" : brain === "chatgpt" ? "in your plan" : one === null ? "price unknown" : money(one)}</span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </Row>
      <div id="limit" className="scroll-mt-8"><Limit key={monthlyLimit} {...{ monthlyLimit, own: active?.id === "custom" || active?.id === "peer", change, busy: busy !== "", problem: failed("limit") }} /></div>
      <p className="px-1 text-[13px] leading-relaxed text-[var(--color-fg-subtle)]">
        Counted from what the companies say about each question, and from their price lists of December 2026. The bill can differ a little.
        {by.some(({ brain, cost: one }) => one === null && brain !== "custom") && " Where nobody told us the price, the dearest one of that company counts for the limit."} What your own server costs can’t be seen from here.
      </p>
    </Section>
  );
}
const big = (text: string) => text[0].toUpperCase() + text.slice(1);

/** `own`: a server of one's own answers. Nobody tells Switchyard what that costs. */
function Limit({ monthlyLimit, own, change, busy, problem }: { monthlyLimit: number | null; own: boolean; change: Change; busy: boolean; problem: string }) {
  const [amount, setAmount] = useState(monthlyLimit === null ? "" : String(monthlyLimit));
  const [unclear, setUnclear] = useState(false);
  const next = limitFrom(amount);
  const save = () => {
    if (next === undefined) setUnclear(true);
    else if (next !== monthlyLimit && !busy) void change("limit", { monthlyLimit: next });
  };
  return (
    <Row title="Stop at a limit" line={own ? "This can’t stop your own server: nobody tells Switchyard what that costs. It counts for the companies: OpenAI, Anthropic, Google and OpenRouter."
      : "When it has cost this much in a month, nobody outside is asked anymore until the next month begins. A model on this computer goes on answering."}>
      <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); save(); }}>
        <span className="relative">
          <span aria-hidden="true" className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-[var(--color-fg-muted)]">$</span>
          <input value={amount} inputMode="decimal" aria-label="Limit for a month, in dollars" placeholder="No limit" onChange={(event) => { setAmount(event.target.value); setUnclear(false); }} className={cn(field, "w-32 pl-7")} />
        </span>
        {next !== monthlyLimit && <button type="submit" disabled={busy} className={button.strong}>{next === null ? "Take the limit away" : "Save"}</button>}
      </form>
      <Problem text={unclear ? "Write it as a plain number, such as 20 or 7.50. Nothing was changed." : problem} />
    </Row>
  );
}
