import { DEPLOY_LABELS, HEALTH_LABELS, MEMORY_WATCH } from "./engine";
import type { ImpactPath, ReplayFrame, ReplayGraph, ReplayReading } from "./types";

export interface BriefInput {
  graph: ReplayGraph;
  frame: ReplayFrame;
  impacts: Map<string, ImpactPath>;
  simulated: ReadonlySet<string>;
  example: boolean;
}

export const serviceAlias = (index: number) => `S${index + 1}`;
const count = (n: number | null): n is number => n !== null && Number.isSafeInteger(n) && n >= 0;
const percent = (n: number | null): n is number => n !== null && Number.isFinite(n) && n >= 0;

function evidence(r: ReplayReading | undefined): string {
  if (!r) return "Unknown";
  const parts = [typeof r.health === "string" && Object.hasOwn(HEALTH_LABELS, r.health) ? HEALTH_LABELS[r.health] : "Unknown"];
  if (count(r.running) && count(r.total)) parts.push(`${r.running}/${r.total} running`);
  if (percent(r.cpu)) parts.push(`peak CPU ${Math.round(r.cpu)}%`);
  if (percent(r.memory)) parts.push(`peak memory ${Math.round(r.memory)}%`);
  if (count(r.errors)) parts.push(`${r.errors} error ${r.errors === 1 ? "line" : "lines"}`);
  for (const mark of new Set(r.deploys.map((d) => d.mark))) {
    if (typeof mark === "string" && Object.hasOwn(DEPLOY_LABELS, mark)) parts.push(`deploy ${DEPLOY_LABELS[mark]}`);
  }
  return parts.join(", ");
}

/** Build from an allowlist. Service names and IDs, domain labels, free-form
 * errors and even the on-screen alias key must stay out of the clipboard. */
export function investigationBrief({ graph, frame, impacts, simulated, example }: BriefInput): string {
  const alias = new Map(graph.nodes.map(({ id }, i) => [id, serviceAlias(i)]));
  const list = (ids: Iterable<string>) => [...ids].map((id) => alias.get(id)).filter(Boolean).join(", ");
  const lines = [example ? "Switchyard Replay · fictional example" : "Switchyard Replay"];
  if ([frame.start, frame.end].every((ts) => Number.isSafeInteger(ts) && Math.abs(ts) <= 8.64e15)) {
    lines.push(`${new Date(frame.start).toISOString()} to ${new Date(frame.end).toISOString()}`);
  }

  const checks = new Set<string>();
  const wiring: string[] = [];
  const routes: string[] = [];
  lines.push("", "Observed in this interval", "Worst sampled state per service. Resource peaks and error counts come from sampled tasks.");
  for (const { id, kind, routes: configured } of graph.nodes) {
    const reading = frame.readings.get(id);
    const label = kind === "database" ? "database" : kind === "compose" ? "stack" : kind === "application" ? "app" : "service";
    lines.push(`- ${alias.get(id)} (${label}) · ${evidence(reading)}`);
    if (count(configured) && configured > 0) routes.push(id);
    const links = graph.edges.filter((edge) => edge.source === id && alias.has(edge.target));
    for (const type of ["reference", "inferred"]) {
      const targets = list(links.filter((edge) => edge.kind === type).map((edge) => edge.target));
      if (targets) wiring.push(`- ${alias.get(id)} ${type === "reference" ? "references" : "may use"} ${targets}`);
    }
    if (reading?.health === "not-running" || reading?.health === "degraded") {
      checks.add("Check replica state and restart history against the intended service count.");
    }
    if (reading?.deploys.some((d) => d.mark === "failed")) checks.add("Check the failed build and whether the previous version kept running.");
    if (reading && percent(reading.memory) && reading.memory >= MEMORY_WATCH) checks.add("Compare memory use with the task limit and check for restarts.");
    if (reading && count(reading.errors) && reading.errors > 0) checks.add("Compare error times across the listed dependencies.");
  }
  lines.push("", "Current wiring · “may use” indicates an inferred link", ...(wiring.length ? wiring : ["No links shown."]));
  const losses = list(simulated);
  lines.push("", losses ? `Rehearsal only · assume loss of ${losses}` : "Possible impact from observed interruptions");
  const explicit = list([...impacts].filter(([, path]) => !path.inferred).map(([id]) => id));
  const inferred = list([...impacts].filter(([, path]) => path.inferred).map(([id]) => id));
  if (explicit) lines.push(`At risk through references · ${explicit}`);
  if (inferred) lines.push(`At risk through inferred links · ${inferred}`);
  lines.push(explicit || inferred ? "Actual impact is unconfirmed." : "No downstream risk identified in the displayed wiring.");
  if (routes.length) lines.push(`Configured routes on ${list(routes)}. Reachability is unknown.`);
  if (losses) checks.add("Check how dependent services handle timeouts and retries before a planned stop.");
  if (routes.length) checks.add("Verify a customer-facing workflow through the configured routes.");
  if (!checks.size) checks.add("Check gaps in the recording and compare with the preceding interval.");
  return [...lines, "", "Next checks", ...[...checks].map((s) => `- ${s}`)].join("\n");
}
