"use client";

import { useEffect, useState } from "react";
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Group, Problem, Waiting } from "@/agent/components/shell/panel-ui";
import { bytes, memorySize } from "@/agent/components/shell/words";
import { apiFetch } from "@/agent/lib/api-client";
import type { ContainerSample as Sample } from "@/agent/lib/container-stats";
import {
  appendLiveSample, LIVE_METRICS_WINDOW_MS, roundTimes, startVisiblePolling, withGaps, type ServiceMetrics,
} from "@/agent/lib/service-metrics-client";
import type { HttpMetrics, HttpPoint } from "@/agent/lib/traefik-metrics";

const MINUTE = 60_000;
const RANGES = [
  { id: "live", label: "Live", ms: LIVE_METRICS_WINDOW_MS },
  { id: "15m", label: "15 min", ms: 15 * MINUTE },
  { id: "1h", label: "1 h", ms: 60 * MINUTE },
  { id: "6h", label: "6 h", ms: 360 * MINUTE },
  { id: "24h", label: "24 h", ms: 1440 * MINUTE },
] as const;
type RangeId = (typeof RANGES)[number]["id"];

/** One color for what a chart is about, gray for what goes with it, red only for errors. */
const MAIN = "var(--color-brand)";
const BESIDE = "var(--color-idle)";
const BAD = "var(--color-danger)";

const percent = (value: number) => `${value >= 10 ? Math.round(value) : Number(value.toFixed(1))}%`;
const milliseconds = (value: number) => (value >= 1000 ? `${Number((value / 1000).toFixed(1))} s` : value > 0 && value < 1 ? "under 1 ms" : `${Math.round(value)} ms`);
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

export function MetricsTab({ appName, active }: { appName: string; active: boolean }) {
  const [seen, setSeen] = useState<{ at: number; samples: Sample[] }>({ at: 0, samples: [] });
  const [status, setStatus] = useState<ServiceMetrics["status"] | null>(null);
  const [range, setRange] = useState<RangeId>("live");
  // null: not known yet. false: nothing is kept for later.
  const [kept, setKept] = useState<boolean | null>(null);
  const [historyError, setHistoryError] = useState("");
  const [liveError, setLiveError] = useState("");
  const live = range === "live";
  const { ms } = RANGES.find(({ id }) => id === range)!;

  useEffect(() => {
    if (!active || !appName) return;
    return startVisiblePolling({
      load: async (signal) => {
        const answer = await apiFetch(`/api/agent/services/metrics/history?app=${encodeURIComponent(appName)}&since=${Date.now() - ms}`, { signal, cache: "no-store" });
        return (await answer.json()) as { enabled: boolean; samples: Sample[] };
      },
      onValue: ({ enabled, samples }) => {
        setHistoryError("");
        setKept(enabled);
        // Live starts with what is known of the last minutes.
        setSeen((before) => (live && before.samples.length ? before : { at: Date.now(), samples }));
      },
      onError: (error) => setHistoryError(error instanceof Error ? error.message : "What it used before can't be loaded."),
      visibility: document,
      intervalMs: live ? null : 20_000,
    });
  }, [appName, active, live, ms]);

  useEffect(() => {
    if (!active || !appName || !live) return;
    return startVisiblePolling({
      load: async (signal) => {
        const answer = await apiFetch(`/api/agent/services/metrics?app=${encodeURIComponent(appName)}`, { signal, cache: "no-store" });
        return (await answer.json()) as ServiceMetrics;
      },
      onValue: ({ status, sample }) => {
        setLiveError("");
        setStatus(status);
        if (status === "running" && sample) setSeen(({ samples }) => ({ at: Date.now(), samples: appendLiveSample(samples, sample) }));
      },
      onError: (error) => {
        setLiveError(error instanceof Error ? error.message : "The numbers can't be loaded.");
        setStatus("unavailable");
      },
      visibility: document,
    });
  }, [appName, active, live]);

  function choose(id: RangeId) {
    if (id === range) return;
    setRange(id);
    setSeen({ at: 0, samples: [] });
    setStatus(null);
    setHistoryError("");
    setLiveError("");
  }

  const newest = seen.samples.at(-1);
  const nothing = !live && kept === false
    ? <>What it used earlier isn’t kept here. <code className="whitespace-nowrap font-mono text-[11px]">npx switchyard-cli up</code> on this computer sets that up.</>
    : live && status === "not-running" ? "It isn’t running, so it uses nothing right now."
    : live && status === "unavailable" ? "Its numbers can’t be read right now. Switchyard tries again every few seconds."
    : !live && kept && !newest ? "Nothing was measured in this time." : null;

  return (
    <div className="grid gap-6">
      <Problem text={liveError || historyError} />
      <div role="group" aria-label="Time" className="flex w-fit rounded-lg border border-[var(--color-border)] p-0.5">
        {RANGES.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            onClick={() => choose(id)}
            aria-pressed={range === id}
            className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${range === id
              ? "bg-[var(--color-brand-soft)] text-[var(--color-brand)]"
              : "text-[var(--color-fg-muted)] hover:text-[var(--color-fg)]"}`}
          >
            {label}
          </button>
        ))}
      </div>

      <Group title="Processor and memory" note={live ? "the last 5 minutes" : undefined}>
        <div aria-live="polite">{nothing && <Note>{nothing}</Note>}</div>
        {!nothing && (newest ? (
          <div className="grid gap-3">
            <div className="grid grid-cols-2 gap-3">
              <Stat label="Processor" value={newest.cpu === null ? "unknown" : percent(newest.cpu)} sub="100% is one full core" />
              <Stat label="Memory" value={newest.memUsed === null ? "unknown" : memorySize(newest.memUsed)} sub={newest.memLimit ? `of ${memorySize(newest.memLimit)}` : ""} />
            </div>
            <Use title="Processor" samples={seen.samples} name="cpu" from={seen.at - ms} to={seen.at} words={percent} />
            <Use title="Memory" samples={seen.samples} name="memUsed" from={seen.at - ms} to={seen.at} words={memorySize} />
          </div>
        ) : !liveError && !historyError && <Waiting />)}
      </Group>

      <Traffic appName={appName} active={active} minutes={live ? 15 : ms / MINUTE} />
    </div>
  );
}

const Note = ({ children }: { children: React.ReactNode }) => (
  <p className="rounded-xl border border-dashed border-[var(--color-border-strong)] px-4 py-3 text-[13px] leading-relaxed text-[var(--color-fg-muted)]">{children}</p>
);

function Stat({ label, value, sub, bad }: { label: string; value: string; sub: string; bad?: boolean }) {
  return (
    <div className="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-3">
      <div className="text-xs text-[var(--color-fg-muted)]">{label}</div>
      <div className={`mt-1 text-lg font-semibold ${bad ? "text-[var(--color-danger)]" : ""}`}>{value}</div>
      <div className="text-xs text-[var(--color-fg-subtle)]">{sub}</div>
    </div>
  );
}

function Panel({ title, keys = [], label, children }: { title: string; keys?: [name: string, color: string][]; label: string; children: React.ReactElement }) {
  return (
    <figure className="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-3">
      <figcaption className="mb-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs">
        <span className="font-medium text-[var(--color-fg-muted)]">{title}</span>
        <span className="flex flex-wrap gap-x-3 text-[var(--color-fg-subtle)]">
          {keys.map(([name, color]) => (
            <span key={name} className="inline-flex items-center gap-1.5"><i aria-hidden className="size-2 rounded-[2px]" style={{ background: color }} />{name}</span>
          ))}
        </span>
      </figcaption>
      <div className="h-36" role="group" aria-label={label}>
        <ResponsiveContainer width="100%" height="100%">{children}</ResponsiveContainer>
      </div>
    </figure>
  );
}

const TICK = { fontSize: 11, fill: "var(--color-fg-subtle)" } as const;
const MARGIN = { top: 6, right: 6, bottom: 0, left: 0 } as const;
const grid = <CartesianGrid vertical={false} stroke="var(--color-rule)" />;
const amounts = (words: (value: number) => string) => (
  <YAxis width={56} tickCount={3} domain={[0, "auto"]} allowDecimals={false} tickFormatter={(value: number) => words(value).replaceAll(" ", "\u00a0")} tick={TICK} axisLine={false} tickLine={false} />
);
const HOVER = {
  contentStyle: { background: "var(--color-bg-elevated)", border: "1px solid var(--color-border-strong)", borderRadius: 8, fontSize: 12 },
  labelStyle: { color: "var(--color-fg-muted)" }, itemStyle: { color: "var(--color-fg)", padding: 0 },
  cursor: { stroke: "var(--color-border-strong)", fill: "var(--color-chart-cursor)" }, isAnimationActive: false,
  // In the order of the legend, not of the alphabet.
  separator: ": ", itemSorter: () => 0,
} as const;

function Use({ title, samples, name, from, to, words }: { title: string; samples: Sample[]; name: "cpu" | "memUsed"; from: number; to: number; words: (value: number) => string }) {
  const most = Math.max(...samples.map((sample) => sample[name] ?? 0));
  return (
    <Panel title={title} label={`${title} from ${clock(from)} to ${clock(to)}, at most ${words(most)}`}>
      <AreaChart data={withGaps(samples)} margin={MARGIN}>
        {grid}
        <XAxis dataKey="ts" type="number" domain={[from, to]} allowDataOverflow ticks={roundTimes(from, to)} tickFormatter={clock} height={20} tick={TICK} axisLine={false} tickLine={false} />
        {amounts(words)}
        <Tooltip {...HOVER} labelFormatter={(at) => new Date(Number(at)).toLocaleTimeString()} formatter={(value) => [words(Number(value)), title]} />
        <Area type="linear" dataKey={name} stroke={MAIN} strokeWidth={2} fill={MAIN} fillOpacity={0.1} isAnimationActive={false} />
      </AreaChart>
    </Panel>
  );
}

function Traffic({ appName, active, minutes }: { appName: string; active: boolean; minutes: number }) {
  const [traffic, setTraffic] = useState<HttpMetrics | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!active || !appName) return;
    return startVisiblePolling({
      load: async (signal) => {
        const answer = await apiFetch(`/api/agent/services/http-metrics?app=${encodeURIComponent(appName)}&range=${minutes}`, { signal, cache: "no-store" });
        return (await answer.json()) as HttpMetrics;
      },
      onValue: (value) => { setError(""); setTraffic(value); },
      onError: (problem) => setError(problem instanceof Error ? problem.message : "The traffic can't be loaded."),
      visibility: document,
      intervalMs: 20_000,
    });
  }, [appName, active, minutes]);

  const { whole, points, since } = traffic ?? { whole: null, points: [], since: null };
  const time = `the last ${minutes < 60 ? `${minutes} minutes` : minutes === 60 ? "hour" : `${minutes / 60} hours`}`;
  const late = whole && since !== null && since > whole.ts + 2 * MINUTE;
  return (
    <Group title="Traffic" note={late ? `counted since ${clock(since)}` : time}>
      {error ? <Problem text={error} />
        : !traffic ? <Waiting />
        : !whole ? <Note>The router that all addresses go through can’t be read right now, so nobody counts who opens this app. Switchyard keeps trying.</Note>
        : !whole.total ? <Note>Nobody opened it in {time}{late ? `, as far as Switchyard knows: it counts since ${clock(since)}` : ""}. Switchyard’s own checks aren’t counted.</Note>
        : <Visits whole={whole} points={points} />}
    </Group>
  );
}

const answered = ({ c2xx, c3xx }: HttpPoint) => (c2xx === null ? null : c2xx + (c3xx ?? 0));

function Visits({ whole, points }: { whole: HttpPoint; points: HttpPoint[] }) {
  const [total, errors, sent, received] = [whole.total, whole.c5xx, whole.egress, whole.ingress].map((value) => value ?? 0);
  const { ms, within } = whole;
  const [from, to] = [points[0].ts, points[points.length - 1].ts];
  const times = roundTimes(from, to);
  // Every bar stands for a few minutes. A full hour belongs to the one that it falls into.
  const ticks = times.map((at) => points.findLast(({ ts }) => ts <= at)!.ts);
  const axis = <XAxis dataKey="ts" ticks={ticks} tickFormatter={(ts) => clock(times[ticks.indexOf(ts)] ?? ts)} interval={0} height={20} tick={TICK} axisLine={false} tickLine={false} />;
  const hover = (words: (value: number) => string) => (
    <Tooltip {...HOVER} labelFormatter={(at) => `${clock(Number(at))} to ${clock(Number(at) + points[1].ts - from)}`} formatter={(value, name) => [words(Number(value)), String(name)]} />
  );
  const count = (value: number) => value.toLocaleString();
  // One error among many visits must be seen. The value that a stacked bar gets here is that of the whole stack.
  const atLeast = (_: unknown, index: number) => (points[index].c5xx ? 3 : 0);
  return (
    <div className="grid gap-3">
      <div className="grid grid-cols-2 gap-3">
        <Stat label="Requests" value={count(total)} sub="one page can take several" />
        <Stat label="Errors" value={count(errors)} sub={errors ? `${percent((100 * errors) / total)} of all requests` : "none in this time"} bad={errors > 0} />
        <Stat label="Sent" value={bytes(sent)} sub={`${bytes(received)} received`} />
        <Stat label="Answer time" value={ms === null ? "unknown" : milliseconds(ms)} sub={ms === null ? "" : within === null ? "1 in 20 takes longer than 5 s" : `on average, 19 of 20 within ${milliseconds(within)}`} />
      </div>
      <Panel title="Requests" label={`${count(total)} requests, ${count(errors)} of them ended with an error`} keys={[["Answered", MAIN], ["Not found or refused", BESIDE], ["Errors", BAD]]}>
        <BarChart data={points} margin={MARGIN}>
          {grid}{axis}{amounts(count)}{hover(count)}
          <Bar name="Answered" dataKey={answered} stackId="all" fill={MAIN} maxBarSize={24} isAnimationActive={false} />
          <Bar name="Not found or refused" dataKey="c4xx" stackId="all" fill={BESIDE} maxBarSize={24} isAnimationActive={false} />
          <Bar name="Errors" dataKey="c5xx" stackId="all" fill={BAD} maxBarSize={24} minPointSize={atLeast} isAnimationActive={false} />
        </BarChart>
      </Panel>
      <Panel title="Data" label={`${bytes(sent)} sent, ${bytes(received)} received`} keys={[["Sent", MAIN], ["Received", BESIDE]]}>
        <BarChart data={points} margin={MARGIN}>
          {grid}{axis}{amounts(bytes)}{hover(bytes)}
          <Bar name="Sent" dataKey="egress" stackId="all" fill={MAIN} maxBarSize={24} isAnimationActive={false} />
          <Bar name="Received" dataKey="ingress" stackId="all" fill={BESIDE} maxBarSize={24} isAnimationActive={false} />
        </BarChart>
      </Panel>
      <Panel title="Answer time, on average" label={ms === null ? "Answer time unknown" : `Answers took ${milliseconds(ms)} on average`}>
        <LineChart data={points} margin={MARGIN}>
          {grid}{axis}{amounts(milliseconds)}{hover(milliseconds)}
          <Line type="linear" name="on average" dataKey="ms" stroke={MAIN} strokeWidth={2} dot={{ r: 2, fill: MAIN, strokeWidth: 0 }} isAnimationActive={false} />
        </LineChart>
      </Panel>
    </div>
  );
}
