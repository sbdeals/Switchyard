import "server-only";
import { randomUUID } from "node:crypto";
import { unstable_rethrow } from "next/navigation";
import { accessLogRoutes } from "@/lib/access-logs";
import { loadWorkspace, type Application, type Service } from "@/lib/dokploy";
import { healthCheckHistory } from "@/lib/health-checks-server";
import { serviceRedactor } from "@/lib/platform/service-redaction";
import { readState, updateState } from "@/lib/platform/state";
import { targetUrl } from "@/lib/site-publisher/domains";
import { getProbeHistory } from "@/lib/site-publisher/history";
import { queryLogs, queryMetrics } from "@/lib/store";
import { getHttpMetrics } from "@/lib/traefik-metrics";
import { OpsAccessError, OpsInputError, parseOpsAction, plansFor, runOwnedPlan } from "./actions";
import { dailyDigest, evaluateAlerts, healthCard, type Probe, type Telemetry } from "./health";
import { DEFAULT_BUDGETS, type AuditEntry, type Budgets, type OpsOverview, type PlaybookResult } from "./model";

export { OpsAccessError, OpsInputError };
export type { OpsOverview, PlaybookResult };

const NAMESPACE = "ops-center";
const DAY = 86_400_000;
const initial = () => ({ budgets: { ...DEFAULT_BUDGETS }, acknowledged: [] as string[], audit: [] as AuditEntry[] });

/** Keep the service label readable across plain text, Markdown and the UI.
 * Exclude URLs, HTML, control characters and values copied out of credentials. */
function displayName(service: Service): string {
  const name = service.name.trim();
  if (!/^[\p{L}\p{N} _-]{1,80}$/u.test(name) || /\bBearer\s/i.test(name)) return "Service";
  const redact = serviceRedactor(service);
  return redact(name) === name ? name : "Service";
}

async function telemetry(service: Service, checks: Probe[], now: number, local: boolean): Promise<Telemetry> {
  const created = Date.parse(service.createdAt ?? "") || 0;
  const [samples, logs] = local ? await Promise.all([
    queryMetrics(service.appName, Math.max(created, now - 5 * 60_000), now),
    queryLogs(service.appName, Math.max(created, now - 15 * 60_000), 50),
  ]) : [[], []];
  const latest = samples.at(-1);
  // Substring matching an app name can include unrelated tenants' routers.
  const labels = service.kind !== "database" && service.domains
    ? accessLogRoutes(service).flatMap(route => route.services) : [];
  // Route labels and probe targets can be reused after a service is recreated.
  // Limit the scraper before bucketing. For its one-minute minimum window,
  // also discard any bucket that could include the former service.
  const ageMinutes = (now - created) / 60_000;
  const traffic = local && ageMinutes > 0
    ? getHttpMetrics(service.appName, Math.min(24 * 60, ageMinutes), new Set(labels)).points
      .filter(point => ageMinutes >= 1 || point.ts >= created)
    : [];
  return {
    serviceId: service.id, name: displayName(service),
    runtime: local ? service.runtime?.health : undefined, deployment: service.status,
    memoryPct: latest?.memPct ?? null, cpuPct: latest?.cpu ?? null,
    logs: logs.map((line) => line.text), checks: checks.filter(check => check.at >= created), traffic,
    playbooks: plansFor(service).map((plan) => plan.option),
  };
}

/** Called after the route has verified the session and read permission.
 * Refresh ownership on every request before reading any per-service history. */
export async function getOpsCenter(scope: string): Promise<OpsOverview> {
  const { services } = await loadWorkspace();
  const ids = new Set(services.map((service) => service.id));
  if (ids.size !== services.length) throw new OpsAccessError("Ambiguous service identity.");
  // Local metrics and logs are keyed only by appName. Older responses lacking
  // serverId cannot establish locality, and two owners cannot share a sample.
  const localNames = new Map<string, number>();
  for (const { serverId, appName } of services) {
    if (serverId === null && appName) localNames.set(appName, (localNames.get(appName) ?? 0) + 1);
  }
  const bindings = new Map(services.filter(service => service.kind === "application").map(service => [
    service.id, new Map((service.domains ?? []).map(domain => [domain.domainId, targetUrl(domain)])),
  ]));
  const [state, checks, liveness] = await Promise.all([
    readState(NAMESPACE, scope, initial),
    services.length ? getProbeHistory(scope, ({ serviceId, domainId, url }) =>
      bindings.get(serviceId)?.get(domainId) === url) : [],
    healthCheckHistory(services.filter((service): service is Application => service.kind === "application" &&
      service.serverId === null && localNames.get(service.appName) === 1)),
  ]);
  const now = Date.now();
  const date = new Date(now).toISOString().slice(0, 10);
  const history = new Map<string, Probe[]>();
  for (const check of [...checks, ...liveness]) {
    if (!ids.has(check.serviceId) || check.at < now - DAY || check.at > now) continue;
    const samples = history.get(check.serviceId) ?? [];
    samples.push(check);
    history.set(check.serviceId, samples);
  }
  const cards = await Promise.all(services.map(async (service) =>
    healthCard(await telemetry(service, history.get(service.id) ?? [], now,
      service.serverId === null && localNames.get(service.appName) === 1), state.budgets),
  ));
  const alerts = evaluateAlerts(cards, state.budgets, date, state.acknowledged);
  return {
    cards, alerts, budgets: state.budgets, digest: dailyDigest(cards, alerts, date),
    audit: state.audit.filter((entry) => ids.has(entry.serviceId)),
  };
}

function record(scope: string, entry: AuditEntry) {
  return updateState(NAMESPACE, scope, initial, (state) => {
    // Persist intent before any disruptive action. Reject overlapping actions
    // for the same service. An interrupted request does not block it forever.
    const recent = (item: AuditEntry) => item.outcome === "started" && Date.now() - Date.parse(item.at) < 300_000;
    if (entry.outcome === "started" && state.audit.some((item) => item.serviceId === entry.serviceId && recent(item))) {
      throw new OpsInputError("A recovery action is already in progress for this service.");
    }
    state.audit = [entry, ...state.audit.filter((item) => item.id !== entry.id)]
      .filter((item, index) => index < 100 || recent(item));
  });
}

function updateBudgets(scope: string, budgets: Budgets) {
  return updateState(NAMESPACE, scope, initial, (state) => {
    state.budgets = budgets;
    state.acknowledged = [];
  });
}

/** scope comes from the route's server-verified write principal. No role, actor,
 * executable, secret or rollback target can be supplied in the command. */
export async function applyOpsAction(scope: string, input: unknown): Promise<{ result?: PlaybookResult }> {
  const action = parseOpsAction(input);
  if (action.action === "budgets") {
    await updateBudgets(scope, action.budgets);
    return {};
  }
  if (action.action === "acknowledge") {
    const { alerts, digest } = await getOpsCenter(scope);
    if (!alerts.some((alert) => alert.id === action.alertId)) throw new OpsInputError("Refresh to see current alerts.");
    await updateState(NAMESPACE, scope, initial, (state) => {
      const today = state.acknowledged.filter((id) => id.startsWith(digest.date + ":"));
      state.acknowledged = [...new Set([...today, action.alertId])];
    });
    return {};
  }

  const { serviceId, playbook, dryRun } = action;
  const { services } = await loadWorkspace({ serviceIds: [serviceId] });
  const matches = services.filter((service) => service.id === serviceId);
  if (matches.length !== 1) throw new OpsAccessError("Access denied.");
  const service = matches[0];
  const plan = plansFor(service).find(({ option }) => option.id === playbook);
  if (!plan) throw new OpsInputError("This action is unavailable for the selected service.");
  const entry: AuditEntry = {
    id: randomUUID(), at: new Date().toISOString(), serviceId, playbook,
    outcome: dryRun ? "preview" : "started",
  };
  await record(scope, entry);
  if (dryRun) return { result: { serviceId, playbook, dryRun, message: plan.option.description } };

  let message: string;
  try {
    message = await runOwnedPlan(service, plan, entry.id);
  } catch (error) {
    await record(scope, { ...entry, outcome: "failed" });
    unstable_rethrow(error);
    if (error instanceof OpsInputError) throw error;
    if (error && typeof error === "object" && "status" in error && error.status === 403) throw new OpsAccessError("Access denied.");
    throw new Error("Action could not be confirmed. Check the service before trying again.");
  }
  await record(scope, { ...entry, outcome: "completed" });
  return { result: { serviceId, playbook, dryRun, message } };
}
