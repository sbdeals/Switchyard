import "server-only";
import { readState, updateState } from "@/lib/platform/state";
import type { DomainChecklist, Monitor, ProbeSample } from "./model";

export type Target = { serviceId: string; domainId: string; url: string };
type Observation = Target & { checklist?: DomainChecklist; monitor: Monitor };
export const emptyMonitor = (): Monitor => ({ threshold: 3, failures: 0, down: false, history: [] });
const empty = (): Observation[] => [];
const namespace = "site-publisher";
const sameDomain = (row: Observation, target: Target) =>
  row.serviceId === target.serviceId && row.domainId === target.domainId;

export async function loadHistory(scope: string) {
  const observations = await readState(namespace, scope, empty);
  return (target: Target) => observations.find(row => sameDomain(row, target) && row.url === target.url);
}

/** Let the operations dashboard exclude removed or reassigned bindings. */
export async function getProbeHistory(scope: string, include?: (target: Target) => boolean) {
  const observations = await readState(namespace, scope, empty);
  const visible = include ? observations.filter(include) : observations;
  return visible.flatMap(({ serviceId, monitor }) =>
    monitor.history.map(({ at, ok, latencyMs }) => ({ serviceId, at, ok, latencyMs })));
}

/** Each binding has its own bounded history. A changed destination starts clean. */
export async function observe(scope: string, target: Target, result: DomainChecklist | { sample: ProbeSample; threshold: number }) {
  await updateState(namespace, scope, empty, rows => {
    const index = rows.findIndex(row => sameDomain(row, target));
    const existing = index === -1 ? undefined : rows.splice(index, 1)[0];
    const row: Observation = existing?.url === target.url ? existing : { ...target, monitor: emptyMonitor() };
    if ("sample" in result) {
      const { sample, threshold } = result;
      const failures = sample.ok ? 0 : row.monitor.failures + 1;
      row.monitor = { threshold, failures, down: failures >= threshold, history: [sample, ...row.monitor.history].slice(0, 50) };
    } else {
      row.checklist = result;
    }
    rows.unshift(row);
    rows.length = Math.min(rows.length, 100);
  });
}
