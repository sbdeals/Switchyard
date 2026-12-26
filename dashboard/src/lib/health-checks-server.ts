import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { environmentAppPort } from "./app-port";
import {
  applicationScope, checkServiceDetail, hasSystemCredentials, request, withSystemSession,
  type Application, type verifySessionForRequest,
} from "./dokploy";
import { evaluateHealthCheck, type HealthCheckConfig, type HealthCheckView, type HealthSample } from "./health-checks";
import { localSwarm, probeTask, restartTask, TargetUnavailable } from "./health-checks-docker";
import { readState, updateState } from "./platform/state";
import { emitProjectWebhook } from "./project-webhooks";

export const HEALTH_CHECK_NAMESPACE = "health-checks";
type Tree = Awaited<ReturnType<typeof verifySessionForRequest>>["tree"];
type Identity = Pick<Application, "id" | "appName" | "projectId" | "environmentId">;
type Target = Identity & { organizationId?: string; port: number | null; ready: boolean };
interface Monitor {
  target: Target;
  swarmId: string;
  config: HealthCheckConfig;
  history: HealthSample[];
  failures: number;
  paused: boolean;
  restart: HealthCheckView["restart"];
  lastRestart: number;
  nextAt: number;
  lease?: string;
}

const initial = (): { monitor: Monitor | null } => ({ monitor: null });
const scopeOf = ({ id, appName, projectId, environmentId }: Identity) =>
  createHash("sha256").update(JSON.stringify([process.env.DOKPLOY_URL, projectId, environmentId, id, appName])).digest("hex");
const validId = (id: unknown) => typeof id === "string" && /^[\w-]{1,128}$/.test(id);

/** Both the signed-in viewer and the background collector must establish
 * membership in their own project tree before fetching this application. */
export async function resolveHealthTarget(tree: Tree, id: string, appName: string): Promise<Target | null> {
  if (!validId(id) || !/^[a-zA-Z0-9][\w.-]{0,255}$/.test(appName)) return null;
  const scope = applicationScope(tree, id);
  if (scope.organizationId !== undefined && !validId(scope.organizationId)) return null;
  const app = await request<{
    applicationId: string; appName: string; serverId: string | null; applicationStatus?: string;
    env?: string; domains?: { port?: number; applicationId?: string; composeId?: string }[];
    environment?: { project?: { organizationId?: string } };
    deployments?: { status: string }[];
  }>(`application.one?applicationId=${encodeURIComponent(id)}`);
  checkServiceDetail("application", id, scope, app);
  if (app.applicationId !== id || app.appName !== appName || app.serverId !== null ||
      (app.environment?.project?.organizationId !== undefined && app.environment.project.organizationId !== scope.organizationId)) return null;
  const port = environmentAppPort(app.env) ?? app.domains?.find(domain =>
    (domain.applicationId == null || domain.applicationId === id) && domain.composeId == null &&
    typeof domain.port === "number" && Number.isInteger(domain.port) && domain.port >= 1 && domain.port <= 65535)?.port;
  const ready = app.applicationStatus === "done" && !app.deployments?.some(d => d.status === "queued" || d.status === "running");
  return { ...scope, id, appName, port: port ?? null, ready };
}

export async function healthCheckView(target: Target): Promise<HealthCheckView> {
  const { monitor } = await readState(HEALTH_CHECK_NAMESPACE, scopeOf(target), initial);
  const row = monitor?.target.organizationId === target.organizationId ? monitor : null;
  return {
    config: row?.config ?? null, port: target.port, last: row?.history[0] ?? null,
    failures: row?.failures ?? 0, restart: row?.restart ?? null,
    paused: !!row && (row.paused || row.target.port !== target.port || !hasSystemCredentials() ||
      Date.now() > row.nextAt + 120_000),
  };
}

export async function saveHealthCheck(target: Target, config: HealthCheckConfig | null) {
  // Never persist the logged-in user's credentials or a network address.
  if (config && (!target.port || !hasSystemCredentials())) throw new TargetUnavailable();
  const swarm = config ? await localSwarm(target.appName) : null;
  await updateState(HEALTH_CHECK_NAMESPACE, scopeOf(target), initial, state => {
    state.monitor = config && swarm ? {
      target, config, swarmId: swarm.ID, nextAt: Date.now(), history: [], failures: 0,
      paused: false, restart: null, lastRestart: 0,
    } : null;
  });
}

export async function probeHealthCheck(target: Target, config: HealthCheckConfig) {
  if (!target.port) throw new TargetUnavailable();
  const swarm = await localSwarm(target.appName);
  // On-demand tests never advance a policy's failure counter or cause restarts.
  return probeTask(swarm.ID, target.port, config);
}

async function currentTarget(monitor: Monitor) {
  const { target } = monitor;
  const current = await withSystemSession(async () =>
    resolveHealthTarget(await request<Tree>("project.all"), target.id, target.appName));
  if (!current || scopeOf(current) !== scopeOf(target) || current.organizationId !== target.organizationId ||
      !current.port || current.port !== target.port) throw new TargetUnavailable();
  return { ...current, port: current.port };
}

/** Scheduler only. The collector reads current ownership; the recovery action
 * can only roll the exact Swarm service version that the probe observed. */
export async function runDueHealthChecks(scope: string) {
  if (!hasSystemCredentials()) return;
  const now = Date.now();
  const { monitor } = await readState(HEALTH_CHECK_NAMESPACE, scope, initial);
  if (!monitor || monitor.nextAt > now || scopeOf(monitor.target) !== scope) return;
  const lease = randomUUID();
  const row = await updateState(HEALTH_CHECK_NAMESPACE, scope, initial, ({ monitor }) => {
    if (!monitor || monitor.nextAt > now) return null;
    monitor.lease = lease;
    monitor.nextAt = now + 120_000;
    return monitor;
  });
  if (!row) return;
  const { config, target } = row;
  const record = <T>(write: (monitor: Monitor) => T) =>
    updateState(HEALTH_CHECK_NAMESPACE, scope, initial, ({ monitor }) => {
      // A newer policy, a disable or an expired reservation cancels old work.
      if (monitor?.lease !== lease || monitor.nextAt <= Date.now()) return;
      monitor.nextAt = now + config.intervalSec * 1000;
      delete monitor.lease;
      return write(monitor);
    });
  let check;
  try {
    const current = await currentTarget(row);
    const swarm = await localSwarm(current.appName, row.swarmId);
    const sample = await probeTask(swarm.ID, current.port, config);
    check = { swarm, sample };
  } catch {
    // Infrastructure failures or a changed binding are not a failed HTTP check.
    await record(state => { state.paused = true; state.failures = 0; state.restart = null; });
    return;
  }
  const { swarm, sample } = check;
  const decision = evaluateHealthCheck(config, row.failures, sample);
  const restart = decision.restart && now - row.lastRestart >= 300_000;
  const accepted = await record(state => {
    state.paused = false;
    state.failures = decision.failures;
    state.history = [sample, ...state.history].slice(0, 100);
    if (sample.ok) state.restart = null;
    if (decision.restart) state.restart = "skipped";
    if (restart) state.lastRestart = now;
    return true;
  });
  if (!accepted || !decision.alert) return;
  // A slow check may span a move, opt-out or redeploy. Revalidate before
  // disclosing even the incident metadata or requesting a restart.
  const current = await currentTarget(row);
  const { monitor: active } = await readState(HEALTH_CHECK_NAMESPACE, scope, initial);
  if (!active || active.history[0]?.at !== sample.at || active.swarmId !== swarm.ID) return;
  if (restart && current.ready && active.lastRestart === now) {
    try {
      await restartTask(swarm);
      await updateState(HEALTH_CHECK_NAMESPACE, scope, initial, ({ monitor }) => {
        if (monitor?.lastRestart === now && monitor.failures) monitor.restart = "requested";
      });
    } catch { /* A concurrent deployment or an unavailable engine skips recovery. */ }
  }
  await emitProjectWebhook(target.projectId, "health.alert", {
    serviceId: target.id, environmentId: target.environmentId, status: sample.status, occurredAt: sample.at,
  }, target.organizationId);
}

/** Ops Center already restricts this input to current, unique local apps. */
export async function healthCheckHistory(services: Application[]) {
  const rows = await Promise.all(services.map(async service => {
    const { monitor } = await readState(HEALTH_CHECK_NAMESPACE, scopeOf(service), initial);
    return monitor;
  }));
  if (!rows.some(Boolean)) return [];
  const tree = await request<Tree>("project.all");
  return rows.flatMap(row => {
    if (!row || row.paused) return [];
    const { target } = row;
    const current = applicationScope(tree, target.id);
    if (current.organizationId !== target.organizationId || current.projectId !== target.projectId ||
        current.environmentId !== target.environmentId) return [];
    return row.history.map(({ at, ok, latencyMs }) => ({ serviceId: target.id, at, ok, latencyMs }));
  });
}
