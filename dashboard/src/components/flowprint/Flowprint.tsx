"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import {
  ArrowLeft, ArrowRight, Bike, CalendarDays, ChartNoAxesCombined, ChevronDown,
  Clock3, Database, FileSpreadsheet, Filter, GitFork, Layers3, Printer, Route,
  SlidersHorizontal, Target, Waypoints,
} from "lucide-react";
import { ThemeToggle } from "@/components/ThemeToggle";
import { buildJourneys, compareGains, project, summarize } from "@/lib/flowprint/analysis";
import { bikeShop } from "@/lib/flowprint/demo";
import { count, duration, percent } from "@/lib/flowprint/format";
import { HOUR, type DatabaseOption, type FlowSource, type Handoff, type HandoffStats, type Journey } from "@/lib/flowprint/types";
import { Casebook } from "./Casebook";
import { JourneyMap } from "./JourneyMap";
import { PathList } from "./PathList";
import { SourceDialog } from "./SourceDialog";
import styles from "./Flowprint.module.css";

const date = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

interface Props {
  databases: DatabaseOption[];
  initialDatabase?: string;
  publicDemo?: boolean;
  discoveryFailed?: boolean;
}

export function Flowprint({ databases, initialDatabase, publicDemo = false, discoveryFailed }: Props) {
  const [picking, setPicking] = useState(!!initialDatabase);
  const [{ source, version }, setSource] = useState({ source: bikeShop, version: 0 });
  const Icon = source.kind === "postgres" ? Database : source.kind === "csv" ? FileSpreadsheet
    : source === bikeShop ? Bike : Printer;
  const times = source.events.map(({ at }) => at);
  const first = date.format(Math.min(...times));
  const last = date.format(Math.max(...times));

  return (
    <main className={styles.page}>
      <nav className="border-b border-border-strong/60 print:hidden" aria-label="Switchyard">
        <div className={styles.wrap + " flex min-h-16 items-center justify-between gap-3"}>
          <div className="flex items-center gap-3 text-sm font-medium max-[360px]:gap-1">
            <svg aria-hidden="true" width="29" height="28" viewBox="0 0 29 28" fill="none" strokeWidth="3.5" strokeLinecap="round">
              <path d="M3 6h5c7 0 6 8 13 8h5" stroke="#ad89ff" />
              <path d="M3 14h5c7 0 6 8 13 8h5" stroke="#717afe" />
              <path d="M3 22h4M22 6h4" stroke="#43d7c4" />
            </svg>
            <span className="max-sm:hidden">Switchyard</span>
            <span className="font-normal text-fg-subtle max-sm:hidden">/</span>
            <span>Flowprint</span>
          </div>
          <div className="flex items-center gap-3 sm:gap-5 max-[360px]:gap-1.5">
            <ThemeToggle />
            <Link href={publicDemo ? "/login?next=/flowprint" : "/"} prefetch={false}
              className="inline-flex items-center gap-1.5 whitespace-nowrap text-[13px] font-medium text-fg-muted hover:text-fg">
              {!publicDemo && <ArrowLeft size={14} aria-hidden="true" />}
              {publicDemo ? "Sign in" : "Services"}
              {publicDemo && <ArrowRight size={14} aria-hidden="true" />}
            </Link>
          </div>
        </div>
      </nav>
      <div className={styles.wrap + " pb-10"}>
        <header className="flex flex-wrap items-center justify-between gap-5 py-7 sm:py-8">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="text-[30px] leading-tight font-semibold tracking-[-0.04em] [overflow-wrap:anywhere]">{source.name}</h1>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-violet/25 bg-violet-soft px-2.5 py-1 text-xs font-medium text-violet">
                <Icon size={15} aria-hidden="true" />
                {source.kind === "demo" ? "Demo data" : source.kind === "csv" ? "Browser only" : "Postgres"}
              </span>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-fg-muted">
              <span className="inline-flex items-center gap-2"><CalendarDays size={14} aria-hidden="true" />{first}{first !== last && ` – ${last}`}</span>
              <span>·</span><span>{count(times.length)} events</span>
            </div>
          </div>
          <div className="flex gap-2.5 print:hidden">
            <button className={styles.button} onClick={() => window.print()}>
              <Printer size={15} aria-hidden="true" /> Print report
            </button>
            <button className={styles.primary} aria-haspopup="dialog" onClick={() => setPicking(true)}>
              <Layers3 size={16} aria-hidden="true" /> Change source
            </button>
          </div>
        </header>
        {discoveryFailed && (
          <p role="alert" className="mb-4 text-sm text-warn">Couldn’t load databases. Reload to try again, or explore an example or CSV.</p>
        )}
        <Analysis key={version} source={source} />
      </div>
      {picking && <SourceDialog databases={databases} publicDemo={publicDemo} initialDatabase={initialDatabase}
        onClose={() => setPicking(false)} onLoad={(next) => {
          setSource({ source: next, version: version + 1 });
          setPicking(false);
        }} />}
    </main>
  );
}

function Analysis({ source }: { source: FlowSource }) {
  const [stage, setStage] = useState("");
  const [target, setTarget] = useState(String(source.targetHours));
  const [cut, setCut] = useState(50);
  const [choice, choose] = useState<Handoff | null>(null);
  const [cases, setCases] = useState<{ list: Journey[]; rescuedOnly: boolean } | null>(null);
  const inspect = (list: Journey[], rescuedOnly = false) => setCases({ list, rescuedOnly });
  const noun = (n: number) => n === 1 ? source.noun.slice(0, -1) : source.noun;
  const valid = Number(target) >= 0.001 && Number(target) <= 87600;
  const targetMs = (valid ? Number(target) : source.targetHours) * HOUR;
  const all = useMemo(() => buildJourneys(source.events), [source]);
  const recorded = useMemo(() => all.filter((job) => job.events.length > 1), [all]);
  const stages = useMemo(() => Array.from(new Set(recorded.flatMap((job) =>
    job.events.map((event) => event.stage)))).sort(), [recorded]);
  const cohort = useMemo(() => stage ? recorded.filter((job) =>
    job.events.some((event) => event.stage === stage)) : recorded, [recorded, stage]);
  const stats = useMemo(() => summarize(cohort, targetMs), [cohort, targetMs]);
  const total = cohort.length;
  const selected = stats.handoffs.find((pair) => pair.from === choice?.from && pair.to === choice.to) ?? stats.handoffs[0];
  const result = project(cohort, selected, cut, targetMs);
  const gains = useMemo(() => compareGains(stats, cut, targetMs), [stats, cut, targetMs]);
  const rescued = gains.get(selected)!;
  const affectedCases = () => inspect(cohort.filter(({ events }) => events.some((event, i) =>
    event.stage === selected.to && events[i - 1]?.stage === selected.from)));
  const metrics = [
    { label: source.noun, value: count(total), icon: Waypoints },
    { label: "Distinct paths", value: count(stats.routes.length), icon: GitFork },
    { label: "Median time", value: duration(stats.median), icon: Clock3 },
    { label: "Within target", value: percent(stats.onTime, total), icon: Target },
  ];
  return (
    <>
      <div className={styles.grid}>
        <section className={styles.card + " flex flex-col"} aria-label="Journey map">
          <div className="flex flex-wrap items-center justify-between gap-2 px-5 pt-4 sm:px-6">
            <h2 className={styles.heading}><Route className="text-violet" size={19} aria-hidden="true" /> Journey map</h2>
            <div className="relative max-w-full">
              <Filter aria-hidden="true" className="pointer-events-none absolute top-2.5 left-3 text-fg-muted" size={14} />
              <select className={styles.filter} aria-label="Filter journeys passing through a stage" value={stage}
                onChange={(event) => { setStage(event.target.value); choose(null); }}>
                <option value="">All {source.noun}</option>
                {stages.map((value) => <option key={value} value={value}>Via {value}</option>)}
              </select>
              <ChevronDown aria-hidden="true" className="pointer-events-none absolute top-2.5 right-2.5 text-fg-muted" size={14} />
            </div>
          </div>
          <dl className={styles.metrics} aria-live="polite">
            {metrics.map(({ label, value, icon: Metric }) => (
              <div key={label}>
                <dt className="flex items-center gap-1.5 text-xs text-fg-muted">
                  <Metric size={14} aria-hidden="true" />{label[0].toUpperCase() + label.slice(1)}
                </dt>
                <dd className="mt-1 text-[22px] leading-tight font-semibold tracking-tight tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
          <JourneyMap stats={stats} selected={selected} onSelect={choose} />
        </section>

        <section className={styles.scenario} aria-labelledby="scenario">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className={styles.heading} id="scenario"><SlidersHorizontal className="text-violet" size={17} aria-hidden="true" /> What if?</h2>
            <label className="flex items-center gap-2 text-xs text-fg-muted">Target
              <span className="flex items-center rounded-lg border border-border-control bg-bg-elevated pr-2 text-fg">
                <input type="number" min={0.001} max={87600} step="any" value={target} aria-label="Target in hours"
                  aria-invalid={!valid} onChange={(e) => setTarget(e.target.value)}
                  onBlur={() => { if (!valid) setTarget(String(source.targetHours)); }}
                  className="h-8 w-[4.4rem] pl-2 text-sm font-medium tabular-nums" />
                h
              </span>
            </label>
          </div>
          {!valid && <p className="text-xs text-warn" role="alert">Use a target from 0.001 to 87,600 hours. Showing {source.targetHours}h.</p>}
          <HandoffSelect gains={gains} options={stats.handoffs} selected={selected} onSelect={choose} />
          <div>
            <label className="flex items-center justify-between gap-3 text-[13px] font-medium" htmlFor="reduce">
              Shorten this handoff by <strong className="font-mono text-base text-violet">{cut}%</strong>
            </label>
            <input id="reduce" type="range" min={0} max={100} step={1} value={cut} aria-valuetext={`${cut}%`}
              className={styles.slider} style={{ backgroundSize: `${cut}% 5px, 100% 5px` }} onChange={(e) => setCut(Number(e.target.value))} />
            <div className="flex items-center justify-between text-xs text-fg-muted">
              <span>Median handoff</span>
              <span className="inline-flex items-center gap-1.5 font-medium tabular-nums">{duration(selected.median)}
                <ArrowRight size={13} aria-label="to" />
                <span className="text-fg">{duration(selected.median * (100 - cut) / 100)}</span>
              </span>
            </div>
          </div>
          <div className={styles.result} aria-live="polite" aria-atomic="true">
            <button className={styles.gain} disabled={!rescued.length} onClick={() => inspect(rescued, true)}
              aria-haspopup="dialog" title={rescued.length ? "See which cases would meet the target" : undefined}>
              <strong className="text-4xl font-semibold tracking-[-0.05em] text-teal tabular-nums">+{count(result.rescued)}</strong>
              <span className="text-[13px] leading-snug font-medium">more {noun(result.rescued)}<br />within {duration(targetMs)}</span>
              {!!rescued.length && <ArrowRight className="ml-auto text-teal print:hidden" size={16} aria-hidden="true" />}
            </button>
            <div className="mt-4 space-y-2.5">
              <Rate label="Observed" value={stats.onTime} total={total} />
              <Rate label="Projected" value={result.onTime} total={total} projected />
            </div>
          </div>
          <div>
            <button className={styles.inspect} onClick={affectedCases} aria-haspopup="dialog">
              <ChartNoAxesCombined size={16} aria-hidden="true" /> Inspect {count(selected.cases)} {noun(selected.cases)}
              <ArrowRight className="ml-auto" size={15} aria-hidden="true" />
            </button>
            <p className="mt-3 text-xs leading-[1.55] text-fg-muted">The cut applies every time this handoff occurs. Other intervals stay fixed.</p>
          </div>
        </section>
      </div>
      <PathList key={stage} routes={stats.routes} noun={source.noun} total={total} targetMs={targetMs} onInspect={inspect} />
      <p className="mt-4 text-xs leading-5 text-fg-muted">
        Each path spans the first to last recorded event. An ending may reflect incomplete data.
        {all.length !== recorded.length && ` Excluded ${count(all.length - recorded.length)} single-event cases.`}
        {" "}All dates use UTC. {source.kind !== "demo" && "Case numbers are temporary aliases."}
      </p>
      {cases && <Casebook rescuedOnly={cases.rescuedOnly} journeys={cases.list} targetMs={targetMs} selected={selected} cutPercent={cut} onClose={() => setCases(null)} />}
    </>
  );
}

function HandoffSelect({ options, selected, onSelect, gains }: {
  gains: Map<HandoffStats, Journey[]>;
  options: HandoffStats[];
  selected: HandoffStats;
  onSelect: (option: HandoffStats) => void;
}) {
  const score = (pair: HandoffStats) => gains.get(pair)!.length;
  const best = options.reduce((top, pair) => score(pair) > score(top) ? pair : top);
  return (
    <div className="text-xs font-medium text-fg-muted">
      <div className="flex flex-wrap items-center justify-between gap-1">
        Handoff
        {score(best) > score(selected)
          ? <button className="text-violet underline" onClick={() => onSelect(best)}>Show best gain (+{count(score(best))})</button>
          : score(best) > 0 ? <span className="text-warn">Biggest on-time gain</span>
          : selected === options[0] && <span className="text-warn">Most total time</span>}
      </div>
      <span className={styles.pair}>
        <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-warn" />
        <span className="min-w-0 [overflow-wrap:anywhere]">{selected.from} → {selected.to}</span>
        <ChevronDown size={15} aria-hidden="true" className="ml-auto shrink-0 text-fg-muted" />
        <select className="absolute inset-0 size-full cursor-pointer opacity-0" value={options.indexOf(selected)}
          aria-label="Handoff to shorten" onChange={(event) => onSelect(options[Number(event.target.value)])}>
          {options.map((pair, i) => (
            <option key={i} value={i}>{pair.from} → {pair.to} · +{count(score(pair))} on time</option>
          ))}
        </select>
      </span>
    </div>
  );
}

function Rate({ label, value, total, projected }: { label: string; value: number; total: number; projected?: boolean }) {
  return (
    <div className="flex items-center gap-2 text-xs text-fg-muted">
      <span className="w-16">{label}</span>
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-border-strong/65">
        <div className={`h-full rounded-full ${projected ? "bg-teal" : "bg-violet"}`} style={{ width: `${value * 100 / total}%` }} />
      </div>
      <span className="w-12 text-right font-mono font-medium text-fg">{percent(value, total)}</span>
    </div>
  );
}
