"use client";

import { useEffect, useMemo, useState } from "react";
import { ArrowUpRight, ChevronRight, FlaskConical, Globe2, ListFilter, Network, Pin, X } from "lucide-react";
import { exampleChapters } from "@/lib/replay/example";
import { DEPLOY_LABELS, focusService, HEALTH_LABELS, interrupted, MEMORY_WATCH, replayEvents, replayFrames, traceImpact } from "@/lib/replay/engine";
import type { ImpactPath, ReplayFrame, ReplayInput, ReplayNode, ReplayReading } from "@/lib/replay/types";
import { cn } from "@/lib/utils";
import { ReplayMap } from "./ReplayMap";
import { ReplayTimeline } from "./ReplayTimeline";
import { ReplayBrief } from "./ReplayBrief";

export type OpenService = (id: string, tab: "logs" | "metrics" | "deployments" | "variables") => void;

const panel = "min-w-0 rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)]";
const button = "inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--color-border-strong)] px-2.5 py-2 text-xs font-medium hover:bg-[var(--color-surface-hover)]";
const muted = "text-xs leading-relaxed text-[var(--color-fg-muted)]";
const time = new Intl.DateTimeFormat("en-GB", { timeStyle: "medium", hourCycle: "h23" });
const signalColor = {
  ok: "var(--color-ok)", danger: "var(--color-danger)", warn: "var(--color-warn)", unknown: "var(--color-violet)",
};

function advice(node: ReplayNode, reading: ReplayReading, path?: ImpactPath): string {
  if (reading.health === "not-running") return "Check for an intentional stop, then look in the logs for startup or connection failures.";
  if (reading.health === "degraded") return "Check which replicas are missing and compare their logs around this interval.";
  if (reading.deploys.some((d) => d.mark === "failed")) return "Check the failed build. An earlier version may still be serving requests.";
  if ((reading.memory ?? 0) >= MEMORY_WATCH) return "Memory reached at least 90% of the sampled limit. Check its trend before changing resources.";
  if (reading.errors) return "Inspect the logs for these errors and check whether a connected service was also in trouble.";
  if (node.remote) return "This service runs on another server. Check its runtime there.";
  if (path) return "Check the dependency path below and verify the affected workflow.";
  if (reading.health === "unknown") return "No verified local runtime sample here. Check a nearby interval or inspect the service directly.";
  if (reading.health === "idle") return "This service was idle. Check whether a deployment was expected.";
  if (reading.health === "scaled") return "The desired replica count was zero. Check whether the service was intentionally paused.";
  if (reading.health === "checking") return "Containers were starting. Step forward to check whether they became ready.";
  return "A running process can still miss requests. Verify the workflow it serves.";
}

function percent(value: number | null) {
  return value === null ? "—" : `${Math.round(value * 10) / 10}%`;
}

/** Each bar is one measured interval. Leave missing samples blank instead of
 * interpolating over the very outage the owner is investigating. */
function Trend({ frames, index, id, metric, onSeek }: {
  frames: ReplayFrame[]; index: number; id: string; metric: "cpu" | "memory" | "errors"; onSeek: (index: number) => void;
}) {
  const values = frames.map((f) => f.readings.get(id)?.[metric] ?? null);
  const peak = Math.max(...values.map((n) => n ?? 0));
  if (peak === 0) return null;
  const high = values.indexOf(peak);
  const label = metric === "errors" ? `${peak} error lines` : `${metric === "cpu" ? "CPU" : "RAM"} at ${percent(peak)}`;
  const title = `Jump to peak · ${label} · ${time.format(frames[high].start)}`;
  const color = metric === "errors" ? "var(--color-danger)" : metric === "cpu" ? "var(--color-info)" : "var(--color-teal)";
  return (
    <button type="button" aria-label={title} title={title} onClick={() => onSeek(high)}
      className="mt-1 block w-full rounded hover:bg-[var(--color-surface-hover)]">
      <svg aria-hidden viewBox={`0 0 ${values.length * 2} 40`} className="h-8 w-full" preserveAspectRatio="none">
        {values.map((value, i) => value !== null && (
          <rect key={i} x={i * 2} width="1.8" y={38 - 34 * value / peak} height={2 + 34 * value / peak}
            fill={color} opacity={i === high ? 1 : 0.65} />
        ))}
        <rect x={index * 2} width="2" height="40" fill="currentColor" />
      </svg>
    </button>
  );
}

function Inspector({ node, frame, frames, baseline, path, simulated, onPin, onSimulate, onOpen, onSeek }: {
  node: ReplayNode; frame: ReplayFrame; baseline?: ReplayFrame; path?: ImpactPath; simulated: boolean;
  onPin: () => void; onSimulate: () => void; onOpen?: OpenService;
  frames: ReplayFrame[]; onSeek: (index: number) => void;
}) {
  const reading = frame.readings.get(node.id)!;
  const before = baseline?.readings.get(node.id);
  const measures = [
    ["Peak CPU", "cpu", percent(reading.cpu), percent(before?.cpu ?? null)],
    ["Peak RAM", "memory", percent(reading.memory), percent(before?.memory ?? null)],
    ["Error lines", "errors", reading.errors ?? "—", before?.errors ?? "—"],
  ] as const;
  return (
    <section aria-label="Selected service" className={cn(panel, "flex flex-col gap-3 p-4")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="min-w-0 text-base font-semibold [overflow-wrap:anywhere]">{node.name}</h3>
        <button type="button" onClick={onPin} aria-pressed={!!baseline} className="inline-flex items-center gap-1 py-1 text-xs text-[var(--color-violet)]">
          <Pin aria-hidden className="size-3.5" /> {baseline ? "Clear comparison" : "Pin to compare"}
        </button>
      </div>
      <div className="text-sm">
        {HEALTH_LABELS[reading.health]}
        {reading.running !== null && <span className={muted}> · {reading.running}/{reading.total} running</span>}
        <span className={muted}> · {reading.samples} {reading.samples === 1 ? "sample" : "samples"}</span>
        {before && baseline && (
          <p className="mt-1 text-xs text-[var(--color-violet)]">
            Pinned at {time.format(baseline.end)} · {HEALTH_LABELS[before.health]}
            {before.running !== null && ` · ${before.running}/${before.total} running`}
          </p>
        )}
      </div>
      <dl className="grid grid-cols-3 gap-1.5">
        {measures.map(([label, metric, value, reference]) => (
          <div key={label} className="rounded-lg bg-[var(--color-surface)] px-2 py-2.5">
            <dt className="text-[11px] text-[var(--color-fg-muted)]">{label}</dt>
            <dd className="mt-1 font-mono text-sm font-medium [overflow-wrap:anywhere]">
              {value}
              <Trend frames={frames} index={frame.index} metric={metric} id={node.id} onSeek={onSeek} />
            </dd>
            {before && <dd className="mt-1 text-[11px] text-[var(--color-violet)]">vs {reference}</dd>}
          </div>
        ))}
      </dl>
      {reading.deploys.length > 0 && (
        <p className="text-xs text-[var(--color-violet)]">Deploy {reading.deploys.map((d) => DEPLOY_LABELS[d.mark]).join(" · ")}</p>
      )}
      <p className={muted}>{simulated
        ? "This loss is simulated. The readings above stay as recorded. Select another service to add it to the rehearsal."
        : advice(node, reading, path)}</p>
      {node.warnings > 0 && (
        <p className="text-xs text-[var(--color-warn)]">{node.warnings} unresolved {node.warnings === 1 ? "reference" : "references"} in current variables. Some connections may be missing.</p>
      )}
      <div className="mt-auto space-y-2">
        <button type="button" className={cn(button, "w-full border-[var(--color-violet)] bg-[var(--color-violet-soft)] text-[var(--color-violet)]")}
          onClick={onSimulate} aria-pressed={simulated}>
          <FlaskConical className="size-4" aria-hidden />{simulated ? "Remove from rehearsal" : "Simulate loss"}
        </button>
        {onOpen && (
          <div role="group" aria-label="Open live service" className="flex flex-wrap gap-1">
            <span className="w-full pt-1 text-[11px] font-medium text-[var(--color-fg-muted)]">Open live service</span>
            {(["logs", "metrics", ...(node.kind === "database" ? [] : ["deployments"] as const), "variables"] as const).map((tab) =>
              <button key={tab} type="button" onClick={() => onOpen(node.id, tab)}
                className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-2 text-xs capitalize text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)]">
                {tab === "deployments" ? "Deploys" : tab}<ArrowUpRight aria-hidden className="size-3" />
              </button>)}
          </div>
        )}
      </div>
    </section>
  );
}

function ImpactList({ nodes, impacts, roots, simulated, onSelect, onReset }: {
  nodes: ReplayNode[]; impacts: Map<string, ImpactPath>; roots: ReadonlySet<string>; simulated: boolean;
  onSelect: (id: string) => void; onReset: () => void;
}) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const routes = nodes.reduce((n, node) => n + (impacts.has(node.id) || roots.has(node.id) ? node.routes : 0), 0);
  const ordered = [...impacts.entries()].sort((a, b) => a[1].ids.length - b[1].ids.length);
  return (
    <section className={cn(panel, "p-4")}>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h3 className="mr-auto flex items-center gap-2 text-sm font-medium">
          <Network className="size-4 text-[var(--color-violet)]" aria-hidden />{simulated ? "Rehearsal" : "Potential impact"}
        </h3>
        {simulated && <button type="button" className={button} onClick={onReset}><X aria-hidden className="size-3" />End rehearsal</button>}
      </div>
      {!roots.size ? (
        <p className={muted}>No stopped or degraded runtime was recorded in this interval. Select a service and simulate its loss to see what depends on it.</p>
      ) : (
        <>
          <p className={cn(muted, "[overflow-wrap:anywhere]")}>
            {simulated ? "Simulating loss of " : "Check first · "}
            <strong className="text-[var(--color-fg)]">{[...roots].map((id) => byId.get(id)?.name).join(", ")}</strong>
            {simulated && ". No services will change."}
          </p>
          <p className={muted}>{impacts.size} dependent {impacts.size === 1 ? "service" : "services"} · {routes} configured {routes === 1 ? "route" : "routes"} in scope</p>
          <div className="mt-2 max-h-52 overflow-y-auto">
            {ordered.map(([id, path]) => (
              <button key={id} type="button" onClick={() => onSelect(id)}
                className="flex w-full flex-wrap items-center gap-1 rounded-lg px-1 py-2.5 text-left text-xs hover:bg-[var(--color-surface-hover)]">
                {byId.get(id)?.routes ? <Globe2 aria-label="Configured route" className="mr-1 size-3.5 text-[var(--color-info)]" /> : null}
                {path.ids.map((step, i) => (
                  <span key={step} className={cn("inline-flex max-w-full items-center gap-1", i && "text-[var(--color-fg-muted)]")}>
                    {i ? <ChevronRight className="size-3 shrink-0" aria-label="uses" /> : null}
                    <span className="min-w-0 [overflow-wrap:anywhere]">{byId.get(step)?.name}</span>
                  </span>
                ))}
                {path.inferred && <span className="ml-auto text-[var(--color-warn)]">Includes a hint</span>}
              </button>
            ))}
          </div>
          <p className={cn(muted, "mt-2")}>Paths follow current wiring. Verify each connection before assuming a customer was affected.</p>
        </>
      )}
    </section>
  );
}

/** The example has no callback into live service drawers. */
export function ReplayPlayer({ input, onOpen }: { input: ReplayInput; onOpen?: OpenService }) {
  const example = !onOpen;
  const frames = useMemo(() => replayFrames(input), [input]);
  const events = useMemo(() => replayEvents(frames), [frames]);
  const issue = events.find((event) => event.severity === "danger" || event.severity === "warn");
  const last = frames.length - 1;
  const [index, setIndex] = useState(example ? exampleChapters[2].index : last);
  const [selected, setSelected] = useState(() => example ? exampleChapters[2].id : focusService(frames[index]));
  const [playing, setPlaying] = useState(false);
  const [pin, setPin] = useState<number | null>(null);
  const [hints, setHints] = useState(true);
  const [simulated, setSimulated] = useState(new Set<string>());
  const [onlySelected, setOnlySelected] = useState(false);
  const graph = useMemo(() => ({
    nodes: input.nodes, edges: input.edges.filter((edge) => hints || edge.kind === "reference"),
  }), [input, hints]);
  const frame = frames[index];
  const chapter = example && exampleChapters.find((c) => c.index === index);
  const roots = simulated.size ? simulated : interrupted(frame);
  const impacts = traceImpact(graph, roots, hints);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const node = byId.get(selected) ?? graph.nodes[0];
  const filtered = onlySelected ? events.filter((e) => e.id === node.id) : events;
  const coverage = [...frame.readings.values()].filter((r) => r.health !== "unknown").length;
  function seek(next: number, id?: string) {
    setPlaying(false);
    setIndex(next);
    if (id) setSelected(id);
  }
  function simulate() {
    setPlaying(false);
    const next = new Set(simulated);
    if (next.has(node.id)) next.delete(node.id);
    else next.add(node.id);
    setSimulated(next);
  }

  useEffect(() => {
    if (!playing) return;
    const timer = window.setTimeout(() => {
      if (index + 1 >= last) setPlaying(false);
      setIndex(Math.min(index + 1, last));
    }, 750);
    const pause = () => { if (document.hidden) setPlaying(false); };
    document.addEventListener("visibilitychange", pause);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", pause);
    };
  }, [playing, index, last]);

  return (
    <>
      {example && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl bg-[var(--color-brand-soft)] px-3 py-2.5">
          {exampleChapters.map((item, i) => (
            <button key={item.index} type="button" aria-pressed={index === item.index}
              className={cn(button, "border-transparent", index === item.index && "border-[var(--color-violet)] bg-[var(--color-bg-elevated)]")}
              onClick={() => { setSimulated(new Set()); seek(item.index, item.id); }}>
              <span className="font-mono text-[var(--color-violet)]">0{i + 1}</span> {item.title}
            </button>
          ))}
          <p className={cn(muted, "min-w-0 flex-[1_1_280px] sm:ml-2")}>
            {chapter ? chapter.detail : "Pick a chapter to jump to the next clue, or scrub the timeline to explore."}
          </p>
        </div>
      )}
      <div className={panel}>
        <ReplayTimeline frames={frames} index={index} playing={playing} onSeek={seek} onToggle={() => {
          if (index === last) setIndex(0);
          setPlaying(!playing);
        }} />
      </div>
      <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className={cn(panel, "overflow-hidden")}>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-[var(--color-border-strong)] px-4 py-3">
            <h3 className="mr-auto text-sm font-medium">
              {simulated.size ? (
                <button type="button" className="flex items-center gap-2 text-[var(--color-violet)]" onClick={() => setSimulated(new Set())}>
                  <FlaskConical className="size-4" aria-hidden />Rehearsing {simulated.size} {simulated.size === 1 ? "loss" : "losses"} · Reset <X aria-hidden className="size-3" />
                </button>
              ) : `${coverage} of ${graph.nodes.length} services observed`}
            </h3>
            {!!issue && !simulated.size && (
              <button type="button" onClick={() => seek(issue.index, issue.id)}
                className="text-xs font-medium text-[var(--color-violet)] hover:underline">
                Jump to last issue
              </button>
            )}
            <label className="inline-flex items-center gap-2 text-xs text-[var(--color-fg-muted)]">
              <input type="checkbox" className="accent-[var(--color-brand-strong)]" checked={hints} onChange={(e) => setHints(e.target.checked)} />
              Include inferred links
            </label>
          </div>
          <ReplayMap graph={graph} frame={frame} selected={node.id} onSelect={setSelected} impacts={impacts} simulated={simulated} />
        </div>
        <Inspector node={node} frame={frame} frames={frames} onSeek={seek} path={impacts.get(node.id)} simulated={simulated.has(node.id)}
          baseline={pin === null ? undefined : frames[pin]} onPin={() => { setPlaying(false); setPin(pin === null ? index : null); }}
          onSimulate={simulate} onOpen={onOpen && ((id, tab) => { setPlaying(false); onOpen(id, tab); })} />
      </div>
      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        <ImpactList nodes={graph.nodes} impacts={impacts} roots={roots} simulated={!!simulated.size} onSelect={setSelected} onReset={() => setSimulated(new Set())} />
        <section className={cn(panel, "p-4")}>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-medium">Turning points · {filtered.length}</h3>
            <button type="button" className={cn(button, "max-w-full", onlySelected && "text-[var(--color-violet)]")}
              aria-pressed={onlySelected} onClick={() => setOnlySelected(!onlySelected)}>
              <ListFilter className="size-3.5 shrink-0" aria-hidden /><span className="truncate">Only {node.name}</span>
            </button>
          </div>
          {!filtered.length && <p className={muted}>No changes or deployment events recorded for this selection.</p>}
          <div className="max-h-60 overflow-y-auto">
            {filtered.slice(0, 120).map((event, i) => (
              <button key={i} type="button" aria-pressed={index === event.index && selected === event.id}
                onClick={() => seek(event.index, event.id)}
                className={cn("flex w-full flex-wrap items-center gap-2 rounded-md px-2 py-2.5 text-xs hover:bg-[var(--color-surface-hover)]",
                  event.index === index && "bg-[var(--color-brand-soft)]")}>
                <span className="size-1.5 rounded-full" style={{ background: signalColor[event.severity] }} />
                <span className="font-mono text-[11px] text-[var(--color-fg-muted)]">{time.format(frames[event.index].start)}</span>
                <span className="min-w-0 flex-[1_1_6rem] truncate text-left">{byId.get(event.id)?.name}</span>
                <span>{event.title}</span>
              </button>
            ))}
          </div>
          {!!filtered.length && <p className={cn(muted, "mt-2")}>{filtered.length > 120 ? "Latest 120. " : ""}Times show the start of each interval.</p>}
        </section>
      </div>
      <ReplayBrief graph={graph} frame={frame} impacts={impacts} simulated={simulated} example={example} onInspect={() => setPlaying(false)} />
      <p className={muted}>
        Each interval shows the worst observed runtime, separate CPU and memory peaks, and error lines detected in sampled logs from one task.
        Select a chart to jump to its peak. Dashes mean no measurement. Wiring and routes reflect the current configuration. A route may be private.
      </p>
    </>
  );
}
