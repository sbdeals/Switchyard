import type { ContainerInfo, ContainerInspectInfo, Service } from "dockerode";
import { ownsContextContainer } from "../dist/context/context-graph/ownership.js";
import { CONTEXT_ID } from "../dist/context/context-graph/project.js";
import { localDocker, toSample } from "./docker.js";

/** Resolved from the permitted Dokploy inventory, never supplied by the caller. */
export interface RuntimeTarget {
  id: string;
  appName: string;
  kind: string;
  serverId?: string | null;
  composeType?: string | null;
}

export interface RuntimeSnapshot {
  health: "running" | "not-running" | "checking" | "degraded" | "unavailable";
  running: number | null;
  total: number | null;
  desired: number | null;
  uptimeSeconds: number | null;
  observedAt: string;
}

export function unavailableRuntime(): RuntimeSnapshot {
  return { health: "unavailable", running: null, total: null, desired: null, uptimeSeconds: null,
    observedAt: new Date().toISOString() };
}

const project = "com.docker.compose.project";
const namespace = "com.docker.stack.namespace";
const swarm = "com.docker.swarm.service.name";
const swarmId = "com.docker.swarm.service.id";
const ownerLabels = ["com.docker.compose.service", swarm, swarmId];

export function isRuntimeTarget(target: RuntimeTarget): boolean {
  if (target.serverId !== null || typeof target.id !== "string" || !CONTEXT_ID.test(target.id) ||
      typeof target.appName !== "string" || !/^[a-z0-9][\w.-]{0,254}$/i.test(target.appName) ||
      !["compose", "application", "database"].includes(target.kind) ||
      target.composeType != null && (target.kind !== "compose" ||
        !["docker-compose", "stack"].includes(target.composeType))) return false;
  try { localDocker(); return true; } catch { return false; }
}

export function isContainerId(id: string): boolean {
  return typeof id === "string" && /^[a-f0-9]{64}$/.test(id);
}

/** A same-named container, one-off job or overlapping Swarm/Compose label
 * must never confer access to another workload. */
export function ownsRuntimeContainer(target: RuntimeTarget, labels?: Record<string, string>): boolean {
  if (!labels || [project, namespace, swarm].some((key) => labels[key] !== undefined && typeof labels[key] !== "string") ||
      !ownsContextContainer(labels, target.appName) || /^true$/i.test(labels["com.docker.compose.oneoff"] ?? "")) return false;
  if (target.kind !== "compose") return labels[swarm] === target.appName &&
    labels[namespace] === undefined && labels[project] === undefined;
  if (target.composeType !== "stack") return labels[project] === target.appName &&
    labels[namespace] === undefined && labels[swarm] === undefined;
  return labels[namespace] === target.appName && !!labels[swarm]?.startsWith(target.appName + "_") &&
    labels[swarm].length > target.appName.length + 1;
}

async function bounded<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
    return await Promise.race([work(controller.signal), timeout]);
  } catch {
    // Docker errors may contain endpoints, container metadata or secrets.
    return null;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function batches<T, R>(items: T[], size: number, signal: AbortSignal, read: (item: T) => Promise<R>) {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += size) {
    signal.throwIfAborted();
    results.push(...await Promise.all(items.slice(i, i + size).map(read)));
  }
  return results;
}

/** Service reads and writes share the same identity checks. */
export async function candidates(target: RuntimeTarget, all: boolean, abortSignal: AbortSignal) {
  if (!isRuntimeTarget(target)) throw new Error("Unverified target");
  const rows = await localDocker().listContainers({ all, abortSignal });
  const matches = rows.filter((row) => ownsRuntimeContainer(target, row.Labels) && (all || row.State === "running"));
  if (matches.some((row) => !isContainerId(row.Id)) || new Set(matches.map((row) => row.Id)).size !== matches.length) {
    throw new Error("Ambiguous Docker identity");
  }
  if (!matches.length || isCompose(target)) return matches;
  // A removed Swarm service may have left tasks with the same name.
  const current = ownedSwarmServices(target, await localDocker().listServices({ abortSignal }));
  return matches.filter((row) => matchesSwarmService(row.Labels, current));
}

export async function verified(target: RuntimeTarget, row: ContainerInfo, abortSignal: AbortSignal, forRestart = false) {
  abortSignal.throwIfAborted();
  if (!isContainerId(row.Id)) throw new Error("Invalid container ID.");
  if (forRestart && !isCompose(target)) {
    const current = ownedSwarmServices(target, await localDocker().listServices({ abortSignal }));
    if (!matchesSwarmService(row.Labels, current)) throw new Error("Swarm service changed");
  }
  const container = localDocker().getContainer(row.Id);
  const info = await container.inspect({ abortSignal });
  abortSignal.throwIfAborted();
  if (!isRuntimeTarget(target) || info.Id !== row.Id || !ownsRuntimeContainer(target, info.Config.Labels) ||
      ownerLabels.some((label) => info.Config.Labels[label] !== row.Labels[label])) {
    throw new Error("Container ownership changed");
  }
  return { container, info };
}

export function isRunning(state: ContainerInspectInfo["State"]) {
  return state.Status === "running" && state.Running === true && state.Dead === false &&
    state.Paused === false && state.Restarting === false;
}

async function inspect(target: RuntimeTarget, row: ContainerInfo, abortSignal: AbortSignal) {
  const { info: { State: state } } = await verified(target, row, abortSignal);
  if (!isRunning(state)) return null;
  // Container creation can predate the last restart by months.
  const started = Date.parse(state.StartedAt);
  const uptime = started > 0 && started <= Date.now() ? Math.floor((Date.now() - started) / 1000) : null;
  return { uptime, health: state.Health == null ? "none" : state.Health.Status };
}

export const isCompose = (t: RuntimeTarget) => t.kind === "compose" && t.composeType !== "stack";
const validCount = (n: number) => Number.isSafeInteger(n) && n >= 0;

export function ownedSwarmServices(target: RuntimeTarget, services: Service[]): Service[] {
  return services.filter(({ Spec }) => Spec?.Name && (Spec.Labels?.[swarm] ?? Spec.Name) === Spec.Name &&
    ownsRuntimeContainer(target, { ...Spec.Labels, [swarm]: Spec.Name }));
}

export function matchesSwarmService(labels: Record<string, string>, services: Service[]): boolean {
  return services.some((s) => typeof s.ID === "string" && s.ID && s.ID === labels[swarmId] && s.Spec?.Name === labels[swarm]);
}

function summarize(target: RuntimeTarget, rows: ContainerInfo[], current: Service[],
  observations: Map<ContainerInfo, Awaited<ReturnType<typeof inspect>>>): RuntimeSnapshot {
  let desired: number | null = null;
  let degraded = false;
  const live = rows.flatMap((c) => observations.get(c) ?? []);
  const running = live.length;
  if (isCompose(target)) {
    // Successful init containers can legitimately exit while the app continues.
    degraded = rows.some((c) => !observations.get(c) && !(c.State === "exited" && /^Exited \(0\)/.test(c.Status)));
  } else if (current.length) {
    desired = 0;
    for (const service of current) {
      const status = service.ServiceStatus;
      if (!status || !validCount(status.DesiredTasks) || !validCount(status.RunningTasks)) return unavailableRuntime();
      // A positive manager-only result may be stale or belong to another worker.
      if (!running && status.RunningTasks > 0) return unavailableRuntime();
      desired += status.DesiredTasks;
      const count = rows.filter((c) => c.Labels[swarmId] === service.ID && observations.get(c)).length;
      if (status.RunningTasks !== count || status.DesiredTasks !== count) degraded = true;
    }
  }
  const total = isCompose(target) ? rows.length : desired ?? running;
  const starting = live.some((c) => c.health === "starting");
  const unhealthy = live.some((c) => c.health === "starting" ? (c.uptime ?? 0) >= 600 :
    !["healthy", "none"].includes(c.health));
  // Manager counts are useful for capacity, never evidence that a local container is running.
  let health: RuntimeSnapshot["health"] = "running";
  if (!running) health = "not-running";
  else if (unhealthy || (isCompose(target) && degraded)) health = "degraded";
  else if (starting) health = "checking";
  else if (degraded) health = "degraded";
  const uptimeSeconds = running && live.every((c) => c.uptime !== null) ? Math.min(...live.map((c) => c.uptime!)) : null;
  return { health, running, total, desired, uptimeSeconds, observedAt: new Date().toISOString() };
}

export async function readRuntimes(targets: readonly RuntimeTarget[]): Promise<Map<string, RuntimeSnapshot>> {
  const result = new Map(targets.map((t) => [t.id, unavailableRuntime()]));
  const local = targets.filter((t, i) => isRuntimeTarget(t) &&
    !targets.some((u, j) => i !== j && (t.appName === u.appName || t.id === u.id)));
  if (!local.length) return result;
  await bounded(5_000, async (abortSignal) => {
    const docker = localDocker();
    const [containers, services] = await Promise.all([
      docker.listContainers({ all: true, abortSignal }),
      local.some((t) => !isCompose(t)) ? docker.listServices({ status: true, abortSignal }).catch(() => null) : [],
    ]);
    const groups = local.filter((t) => isCompose(t) || services).map((target) => {
      const current = isCompose(target) ? [] : ownedSwarmServices(target, services ?? []);
      const rows = containers.filter((c) => ownsRuntimeContainer(target, c.Labels) &&
        (isCompose(target) || matchesSwarmService(c.Labels, current)));
      return { target, rows, current };
    });
    const pending = groups.flatMap(({ target, rows }) =>
      rows.filter((c) => c.State === "running").map((row) => ({ target, row })));
    if (pending.length > 128 || new Set(pending.map(({ row }) => row.Id)).size !== pending.length) return;
    const failed = new Set<string>();
    const observations = new Map<ContainerInfo, Awaited<ReturnType<typeof inspect>>>();
    await batches(pending, 8, abortSignal, async ({ target, row }) => {
      try { observations.set(row, await inspect(target, row, abortSignal)); }
      catch { failed.add(target.id); }
    });
    abortSignal.throwIfAborted();
    for (const { target, rows, current } of groups) {
      if (!failed.has(target.id)) result.set(target.id, summarize(target, rows, current, observations));
    }
  });
  return result;
}

/** A complete aggregate or no sample. Never expose individual IDs, stats or
 * a partial total when one of the containers disappears during collection. */
export async function readRuntimeMetrics(target: RuntimeTarget) {
  return bounded(10_000, async (abortSignal) => {
    const rows = await candidates(target, false, abortSignal);
    if (!rows.length || rows.length > 16) return null;
    const samples = await batches(rows, 4, abortSignal, async (row) => {
      const { container, info } = await verified(target, row, abortSignal);
      if (!isRunning(info.State)) throw new Error("Container stopped.");
      const options = { stream: false as const, abortSignal };
      const stats = await container.stats(options);
      const cpu = [stats.cpu_stats, stats.precpu_stats];
      if (stats.id !== undefined && stats.id !== row.Id ||
          !validCount(stats.memory_stats.usage) || !validCount(stats.memory_stats.limit) ||
          !validCount(stats.memory_stats.stats?.cache ?? 0) ||
          cpu.some((s) => !Number.isFinite(s.cpu_usage.total_usage) || !Number.isFinite(s.system_cpu_usage))) {
        throw new Error("Invalid sample.");
      }
      return toSample(stats);
    });
    const cpuPercent = Math.round(samples.reduce((sum, s) => sum + s.cpuPercent, 0) * 100) / 100;
    const memUsedBytes = samples.reduce((sum, s) => sum + s.memUsedBytes, 0);
    const memLimitBytes = samples.reduce((sum, s) => sum + s.memLimitBytes, 0);
    if (!Number.isFinite(cpuPercent) || cpuPercent < 0 || !validCount(memUsedBytes) || !validCount(memLimitBytes)) return null;
    return { cpuPercent, memUsedBytes, memLimitBytes, sampledContainers: samples.length };
  });
}
