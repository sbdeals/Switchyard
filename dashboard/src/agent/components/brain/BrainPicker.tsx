"use client";

import { Fragment, useEffect, useEffectEvent, useId, useState } from "react";
import { motion, useReducedMotion } from "framer-motion";
import { ChevronDown, Lock } from "lucide-react";
import type { Job } from "@/agent/lib/core/types";
import type { BrainInfo } from "@/agent/lib/models/types";
import { api } from "@/agent/components/shell/api";
import { useAssistant } from "@/agent/components/shell/assistant";
import { Mark } from "@/agent/components/shell/Mark";
import { button, Problem, Waiting } from "@/agent/components/shell/panel-ui";
import { cn } from "@/agent/lib/utils";
import { ChatGpt } from "./ChatGpt";
import { Here } from "./Here";
import { Keys } from "./Keys";
import { Lamp } from "./parts";
import { useAct, useBrain, type Acting, type BrainAccess } from "./use-brain";
import { compare, onDuty, wayOf, type Comparison, type Way } from "./words";

/** The ways to think, to choose from: on the page "Brain", and at the first start. `onReady`: the chosen one works. */
export function BrainPicker({ onReady, access }: { onReady?: () => void; access?: BrainAccess }) {
  return access ? <Ways {...access} onReady={onReady} /> : <Alone onReady={onReady} />;
}
const Alone = ({ onReady }: { onReady?: () => void }) => <Ways {...useBrain()} onReady={onReady} />;

/**
 * Where each way and its details stand: under each other in a narrow column,
 * or side by side, line by line at the same height, with the details below.
 */
const PLACES: Record<Way, { card: string; details: string }> = {
  here: { card: "[grid-row:2]", details: "[grid-row:3]" },
  plan: { card: "mt-14 [grid-row:4] @3xl:col-start-2 @3xl:mt-0", details: "[grid-row:5]" },
  key: { card: "mt-3 [grid-row:6] @3xl:col-start-3 @3xl:mt-0", details: "[grid-row:7]" },
};

function Ways({ brain, problem, jobs, reload, onReady }: BrainAccess & { onReady?: () => void }) {
  const [chosen, setChosen] = useState<Way | "none" | null>(null);
  const acting = useAct(reload);
  const answering = brain?.active?.label;
  const ready = useEffectEvent(() => onReady?.());
  useEffect(() => { if (answering) ready(); }, [answering]);
  const id = useId();
  const calm = useReducedMotion() ?? false;
  if (!brain) return problem ? <Problem text={problem} /> : <Waiting lines={4} />;

  const active = brain.active && brain.active.id !== "peer" ? wayOf(brain.active.id) : null;
  const open = chosen ?? active ?? "here";
  return (
    <div className="@container">
      <div className="grid grid-cols-1 @3xl:grid-cols-3 @3xl:gap-x-8 @3xl:overflow-hidden @3xl:rounded-3xl @3xl:border @3xl:border-[var(--color-rule)] @3xl:bg-[var(--color-yard)] @3xl:p-7 @3xl:[background-image:radial-gradient(circle_at_1px_1px,var(--color-canvas-dots)_1px,transparent_1.2px)] @3xl:[background-size:22px_22px]">
        <Fence />
        <Tracks active={active} closed={brain.private} busy={brain.state.stage === "reading" || brain.state.stage === "answering"} />
        {compare(brain, jobs.find(({ state }) => state === "running")).map((one) => (
          <Fragment key={one.way}>
            <Card one={one} brain={brain} used={active === one.way} open={open === one.way} id={`${id}-${one.way}`} className={PLACES[one.way].card} onOpen={() => setChosen(open === one.way ? "none" : one.way)} />
            {open === one.way && (
              <motion.section
                id={`${id}-${one.way}`} aria-label={one.title}
                initial={calm ? false : { opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.22, ease: "easeOut" }}
                className={cn(
                  "col-start-1 min-w-0 px-1 pb-2 pt-5 @3xl:col-span-3 @3xl:-mx-7 @3xl:-mb-7 @3xl:mt-9 @3xl:border-t @3xl:border-[var(--color-rule)] @3xl:bg-[var(--color-bg-elevated)] @3xl:p-7 @3xl:[grid-row:9]",
                  PLACES[one.way].details,
                )}
              >
                <Details {...{ way: one.way, brain, jobs, acting }} />
              </motion.section>
            )}
          </Fragment>
        ))}
      </div>
    </div>
  );
}

function Details({ way, brain, jobs, acting }: { way: Way; brain: BrainInfo; jobs: Job[]; acting: Acting }) {
  if (way === "here") return <Here {...{ brain, jobs, acting }} />;
  return (
    <div className="grid gap-5">
      {brain.private && (
        <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2.5 rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-surface)] px-4 py-3">
          <p className="inline-flex min-w-0 flex-1 basis-64 items-center gap-2.5 text-[14px]"><Lock className="size-4 shrink-0 text-[var(--color-fg-muted)]" aria-hidden="true" />{brain.active?.peerId ? "Only the selected paired computer can answer." : "Private mode is on, so nobody outside of this computer is asked."}</p>
          <button type="button" disabled={acting.busy !== ""} onClick={() => void acting.act("open", () => api("/api/agent/brain", { method: "PATCH", body: { private: false } }))} className={button.plain}>Switch it off</button>
          <Problem text={acting.failed("open")} />
        </div>
      )}
      {way === "plan" ? <ChatGpt {...{ brain, acting }} /> : <Keys {...{ brain, acting }} />}
    </div>
  );
}

/** One of the ways. The same four questions are answered for each, so that they can be compared. */
function Card({ one, brain: { state }, used, open, id, className, onOpen }: {
  one: Comparison; brain: BrainInfo; used: boolean; open: boolean; id: string; className: string; onOpen: () => void;
}) {
  const facts = [["You pay", one.pay], ["Who reads it", one.reads], ["Good for", one.good], ["Speed", one.speed]] as const;
  return (
    <article className={cn(
      "relative z-[1] col-start-1 grid gap-y-2 rounded-2xl border bg-[var(--color-surface)] px-4 pb-3 pt-4 transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[var(--color-brand)] sm:px-5 @3xl:grid-rows-subgrid @3xl:[grid-row:2/span_7]",
      used ? "border-[var(--color-brand)]" : open ? "border-[var(--color-border-control)]" : "border-[var(--color-border-strong)] hover:border-[var(--color-border-control)]", className,
    )}>
      <h2 className="display text-[22px]">
        <button type="button" aria-expanded={open} aria-controls={open ? id : undefined} onClick={onOpen} className="text-left outline-none after:absolute after:inset-0 after:rounded-2xl">{one.title}</button>
      </h2>
      <p className="-mt-0.5 mb-2 text-[13.5px] leading-snug text-[var(--color-fg-muted)]">{one.line}</p>
      <dl className="contents">
        {facts.map(([question, answer]) => (
          <div key={question} className="grid grid-cols-[5.6rem_minmax(0,1fr)] gap-x-3 text-[13.5px] leading-snug"><dt className="text-[var(--color-fg-subtle)]">{question}</dt><dd>{answer}</dd></div>
        ))}
      </dl>
      <p className="mt-2 flex items-center gap-2.5 border-t border-[var(--color-rule)] pt-3 text-[13px] text-[var(--color-fg-muted)]">
        {used && <Lamp stage={state.stage} className="mx-1" />}
        <span className={cn("min-w-0 flex-1 truncate", one.tone === "waits" && "text-[var(--color-warn)]", one.tone === "wrong" && "text-[var(--color-danger)]")}>
          {used && state.stage !== "getting" ? <span className="text-[var(--color-fg)]">{onDuty(state.stage)}</span> : one.status}
        </span>
        <ChevronDown className={cn("size-4 shrink-0 text-[var(--color-fg-subtle)] transition-transform", open && "rotate-180")} aria-hidden="true" />
      </p>
      {/* The details below belong to this one. */}
      {open && <span aria-hidden="true" className="absolute -bottom-[45px] left-1/2 hidden size-4 -translate-x-1/2 rotate-45 border-l border-t border-[var(--color-rule)] bg-[var(--color-bg-elevated)] @3xl:block" />}
    </article>
  );
}

/** Everything inside of it stays in this computer. A fieldset, because its dashes make room for the name on any background. */
function Fence() {
  return (
    <fieldset aria-hidden="true" className="pointer-events-none col-start-1 -mx-2.5 -mb-3 -mt-[11px] min-w-0 rounded-[22px] border border-dashed border-[var(--color-border-control)]/70 [grid-row:1/span_3] sm:-mx-4 @3xl:-mb-4 @3xl:[grid-row:1/span_8] @3xl:bg-[var(--color-bg-elevated)]/60">
      <legend className="display ml-5 px-2 text-[15px] leading-[22px] text-[var(--color-fg-muted)]">This computer</legend>
    </fieldset>
  );
}

/** Two thin rails: straight on, or down into a card. Where two of them share the way, they are one: none of the colours lets another one through. */
function Track({ lit, closed, curve, className }: { lit: boolean; closed?: boolean; curve?: boolean; className: string }) {
  const line = "absolute border-current";
  const colour = lit ? "z-[1] text-[var(--color-brand)]" : closed ? "text-[color-mix(in_oklab,var(--color-border-control)_22%,var(--color-yard))]" : "text-[color-mix(in_oklab,var(--color-border-control)_55%,var(--color-yard))]";
  return (
    <span aria-hidden="true" className={cn("absolute", colour, className)}>
      {curve ? <><span className={cn(line, "inset-0 rounded-tr-[26px] border-r-[1.5px] border-t-[1.5px]")} /><span className={cn(line, "bottom-0 left-0 right-[5px] top-[5px] rounded-tr-[21px] border-r-[1.5px] border-t-[1.5px]")} /></>
        : <span className={cn(line, "inset-0 border-y-[1.5px]")} />}
    </span>
  );
}

/** Where a question goes: from the assistant to the one that answers. The way out of this computer ends at the fence while private mode is on. */
function Tracks({ active, closed, busy }: { active: Way | null; closed: boolean; busy: boolean }) {
  const { info } = useAssistant();
  const outside = active === "plan" || active === "key";
  const run = "left-0 top-[41px] h-[6.5px]";
  return (
    <>
      <div className="col-start-1 h-3 [grid-row:1] @3xl:h-[104px]">
        <div className="relative hidden h-full @3xl:block">
          <span className="absolute left-0 top-[23px] z-[2] inline-flex h-[42px] max-w-[11rem] items-center gap-2 rounded-xl border border-[var(--color-brand)] bg-[var(--color-surface)] px-3 text-[14px] font-semibold">
            <Mark className={cn("size-[18px] shrink-0", busy && "motion-safe:animate-pulse")} /> <span className="truncate">{info?.name ?? "Your assistant"}</span>
          </span>
          <Track lit={active === "here"} className="bottom-0 left-[30px] top-[60px] w-[6.5px] [&>span]:border-x-[1.5px] [&>span]:border-y-0" />
          <Track lit={outside} className={cn("left-6 top-[41px] h-[6.5px]", closed ? "right-2" : "-right-8")} />
          {closed && <span aria-hidden="true" className="absolute right-0 top-[34px] h-5 w-[3px] rounded-full bg-[var(--color-fg-subtle)] before:absolute before:right-0 before:top-[4px] before:h-[3px] before:w-2.5 before:rounded-full before:bg-inherit after:absolute after:bottom-[4px] after:right-0 after:h-[3px] after:w-2.5 after:rounded-full after:bg-inherit" />}
        </div>
      </div>
      <div className="relative hidden [grid-row:1] @3xl:col-start-2 @3xl:block">
        <Track lit={active === "key"} closed={closed} className={cn(run, "-right-8")} />
        <Track lit={active === "plan"} closed={closed} curve className="bottom-0 left-0 right-1/2 top-[41px]" />
      </div>
      <span aria-hidden="true" className="display col-start-1 ml-3 mt-7 self-start text-[15px] text-[var(--color-fg-muted)] [grid-row:4] @3xl:col-start-2 @3xl:-mt-[11px] @3xl:ml-0 @3xl:[grid-row:1]">Outside</span>
      <div className="relative hidden [grid-row:1] @3xl:col-start-3 @3xl:block">
        <Track lit={active === "key"} closed={closed} curve className="bottom-0 left-0 right-1/2 top-[41px]" />
      </div>
    </>
  );
}
