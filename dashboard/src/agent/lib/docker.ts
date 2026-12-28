/**
 * Server-only Docker access for live logs and metrics.
 *
 * Our BFF runs on the host with access to the Docker socket (the same one
 * Dokploy uses), so we read container logs and stats straight from the Docker
 * API instead of reverse-engineering Dokploy's WebSocket transport. A Dokploy
 * service's `appName` identifies its Swarm service, stack namespace, or compose
 * project label.
 */
import "server-only";
import Docker from "dockerode";
import { totalmem } from "node:os";
import { addAbortSignal, PassThrough, Readable, type Duplex } from "node:stream";
import type { DockerVolumeUsage } from "./volume-usage";
import { parseDockerLogLines, type ExportLogLine } from "./log-export";
import { environmentLogSecrets } from "./log-secret-policy";
import type { ImageServiceKind, RunningServiceImage } from "./image-update";
import { sumContainerSamples, toContainerSample, type ContainerSample } from "./container-stats";
import { readRegistryImageExposedPorts, readRegistryImageVolumes } from "./image-exposed-ports";
import { parseImageReference } from "./image-ref";
import { ROUTERS, appOf, listContainers, routerIn, trueLabels } from "./labels";
import { parseListeningPorts, type ListeningPorts } from "./listening-ports";
import { normalizeCurrentSwarmConfiguration, type CurrentSwarmConfiguration } from "./deployment-runtime-config";
import {
  containerInDeploymentWindow,
  DEPLOYMENT_RUNTIME_BYTE_LIMIT,
  DEPLOYMENT_RUNTIME_CONTAINER_LIMIT,
  DEPLOYMENT_RUNTIME_LINE_LIMIT,
  scopeDeploymentRuntimeLines,
  type DeploymentRuntimeWindow,
} from "./deployment-runtime-logs";

const socketPath = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
const docker = new Docker({ socketPath });

/**
 * Default ceiling for a one-shot Docker API call (list/logs/stats/inspect/exec
 * setup). These are single request/response round-trips over the socket; if the
 * daemon is wedged (mid-restart, socket stalled, host under load) they can
 * otherwise never settle and hang whatever awaits them. Overridable via
 * DOCKER_OP_TIMEOUT_MS.
 */
const DOCKER_OP_TIMEOUT_MS = Number(process.env.DOCKER_OP_TIMEOUT_MS) || 12_000;

/** Thrown when a bounded Docker call exceeds its deadline. */
export class DockerTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DockerTimeoutError";
  }
}

/**
 * Reject with a DockerTimeoutError if `p` hasn't settled within `ms`. The
 * underlying Docker call isn't truly cancellable, but the caller stops waiting,
 * which is what unblocks the tool loop. A settled promise clears the timer so we
 * don't hold the event loop open.
 */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new DockerTimeoutError(`${label} timed out after ${ms}ms`)),
      ms,
    );
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

const VOLUME_USAGE_CACHE_MS = 30_000;
let volumeUsageCache: { expiresAt: number; volumes: DockerVolumeUsage[] | null } | null = null;
let volumeUsageRequest: Promise<DockerVolumeUsage[] | null> | null = null;

/** Read volume sizes once per 30 seconds, sharing in-flight requests across callers. */
export async function listVolumeDiskUsage(): Promise<DockerVolumeUsage[] | null> {
  if (volumeUsageCache && Date.now() < volumeUsageCache.expiresAt) {
    return volumeUsageCache.volumes;
  }
  if (volumeUsageRequest) return volumeUsageRequest;

  const controller = new AbortController();
  volumeUsageRequest = withTimeout(
    new Promise<unknown>((resolve, reject) => {
      // dockerode.df currently drops query options, so use its existing socket modem.
      docker.modem.dial({
        path: "/system/df?",
        method: "GET",
        options: { type: "volume" },
        statusCodes: { 200: true, 500: "server error" },
        abortSignal: controller.signal,
      }, (error, data) => {
        if (error) reject(error);
        else resolve(data);
      });
    }),
    DOCKER_OP_TIMEOUT_MS,
    "volume disk usage",
  ).then((data) => {
    if (!data || typeof data !== "object" || !("Volumes" in data) || !Array.isArray(data.Volumes)) {
      return null;
    }
    if (!data.Volumes.every((volume) => volume && typeof volume.Name === "string")) {
      return null;
    }
    return data.Volumes as DockerVolumeUsage[];
  }).catch(() => {
    controller.abort();
    return null;
  }).then((volumes) => {
    // Cache unavailable results too, so an offline daemon is not hammered on every render.
    volumeUsageCache = { expiresAt: Date.now() + VOLUME_USAGE_CACHE_MS, volumes };
    return volumes;
  }).finally(() => {
    volumeUsageRequest = null;
  });

  return volumeUsageRequest;
}

/** The ports that a local image exposes, or null when it isn't on this machine. */
export async function readLocalImagePorts(image: string): Promise<string[] | null> {
  // Dockerode interpolates the name into an Engine API path.
  image = image.trim();
  if (!parseImageReference(image)) return null;
  try {
    const detail = await withTimeout(
      docker.getImage(image).inspect(),
      DOCKER_OP_TIMEOUT_MS,
      "Reading image ports",
    );
    return Object.keys(detail.Config?.ExposedPorts ?? {});
  } catch {
    return null;
  }
}

/** Prefer the local image, then public registry metadata before the first pull. */
export async function readImageExposedPorts(image: string, allowRegistry = true): Promise<string[]> {
  image = image.trim();
  const ports = await readLocalImagePorts(image);
  if (ports || !allowRegistry || !parseImageReference(image)) return ports ?? [];
  return readRegistryImageExposedPorts(image);
}

/** The folders that an image wants to keep ("VOLUME"), or null when nobody knows. */
export async function readImageVolumes(image: string, allowRegistry = true): Promise<string[] | null> {
  image = image.trim();
  if (!parseImageReference(image)) return null;
  try {
    const { Config } = await withTimeout(docker.getImage(image).inspect(), DOCKER_OP_TIMEOUT_MS, "Reading what an image keeps");
    return Object.keys(Config?.Volumes ?? {});
  } catch {
    return allowRegistry ? readRegistryImageVolumes(image) : null;
  }
}

const swarmOwner = "com.docker.swarm.service.name";

function isolatedNetwork(detail: Docker.ContainerInspectInfo): boolean {
  const mode = detail.HostConfig?.NetworkMode;
  return typeof mode === "string" && mode !== "host" && !mode.startsWith("container:") &&
    !Object.hasOwn(detail.NetworkSettings?.Networks ?? {}, "host") &&
    !["/var/run/docker/netns/default", "/run/docker/netns/default", "/proc/1/ns/net"].includes(detail.NetworkSettings?.SandboxKey ?? "");
}

const socketCommand = "cat /proc/net/tcp && { [ ! -r /proc/net/tcp6 ] || cat /proc/net/tcp6; }";

async function readTaskSockets(container: Docker.Container, execIds: string[], signal: AbortSignal): Promise<ListeningPorts | null> {
  try {
    // Disconnecting from Docker bounds the dashboard request but may leave the
    // command running. Inspect the task's active execs before starting another.
    for (const id of execIds) {
      const probe = await docker.getExec(id).inspect({ abortSignal: signal });
      if (probe.Running && probe.ProcessConfig.arguments[0] === "-c" && probe.ProcessConfig.arguments[1] === socketCommand) return null;
    }
    signal.throwIfAborted();
    const exec = await container.exec({
      Cmd: ["sh", "-c", socketCommand],
      AttachStdin: false, AttachStdout: true, AttachStderr: true, Tty: false, abortSignal: signal,
    });
    const stream = addAbortSignal(signal, await exec.start({ hijack: true, stdin: false, abortSignal: signal }));
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of stream) {
      length += chunk.length;
      if (length > 128 * 1024) return null;
      chunks.push(chunk);
    }
    const result = await exec.inspect({ abortSignal: signal });
    if (result.ExitCode !== 0 || result.Running) return null;
    return parseListeningPorts(demuxDockerFrames(Buffer.concat(chunks)));
  } catch {
    return null;
  }
}

/** What a command says that was run in a container, or an error if it failed. The command is never a shell line. */
export async function execIn(containerId: string, argv: string[], user?: string): Promise<string> {
  const signal = AbortSignal.timeout(DOCKER_OP_TIMEOUT_MS);
  const exec = await docker.getContainer(containerId).exec({
    Cmd: argv, AttachStdout: true, AttachStderr: true, Tty: false, abortSignal: signal, ...(user ? { User: user } : {}),
  });
  const stream = addAbortSignal(signal, await exec.start({ hijack: true, stdin: false, abortSignal: signal }));
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of stream) {
    if ((length += chunk.length) > 16 * 1024 * 1024) throw new Error(`${argv[0]} said too much.`);
    chunks.push(chunk);
  }
  const text = demuxDockerFrames(Buffer.concat(chunks));
  if ((await exec.inspect({ abortSignal: signal })).ExitCode !== 0) throw new Error(`${argv[0]} failed: ${text.trim().slice(0, 200)}`);
  return text;
}

/** Traefik, which serves the sites. `all`: also when it isn't running. */
export async function findTraefik(all = false): Promise<string | null> {
  const found = await listContainers(docker, { all, filters: { name: ROUTERS }, abortSignal: AbortSignal.timeout(DOCKER_OP_TIMEOUT_MS) });
  // "name" also finds parts of names.
  return ROUTERS.map((name) => found.find((item) => routerIn(item) === name)).find(Boolean)?.Id ?? null;
}

/**
 * Traefik's own numbers, as text. It only answers inside its container, where
 * no app can ask it, so ask from in there.
 */
export async function readTraefikMetrics(): Promise<string> {
  const id = await findTraefik();
  if (!id) throw new Error("Traefik isn't running.");
  return execIn(id, ["wget", "-q", "-O", "-", "-T", "4", "-Y", "off", "http://127.0.0.1:8080/metrics"]);
}

export type ServicePortEvidence = { sockets: ListeningPorts } | { logs: string[] };
const pendingPortReads = new Map<string, Promise<ServicePortEvidence | null>>();

/** Socket and startup-log evidence must belong to the same, still-running application task. */
export async function readServicePortEvidence(
  appName: string,
  allowed: Set<string>,
  readLogTail: (id: string, since: string, signal: AbortSignal) => Promise<{ lines: string[]; truncated: boolean }>,
): Promise<ServicePortEvidence | null> {
  if (!appName || !allowed.has(appName)) return null;
  const pending = pendingPortReads.get(appName);
  if (pending) return pending;
  const controller = new AbortController();
  const signal = controller.signal;
  const read = async (): Promise<ServicePortEvidence | null> => {
    const containers = await listContainers(docker, {
      all: false, filters: { label: [`${swarmOwner}=${appName}`] }, abortSignal: signal,
    });
    const current = containers.filter((item) => item.Labels?.[swarmOwner] === appName && item.State === "running")
      .sort((a, b) => b.Created - a.Created)[0];
    signal.throwIfAborted();
    if (!current) return null;
    const container = docker.getContainer(current.Id);
    const isCurrent = (detail: Docker.ContainerInspectInfo) => detail.Id === current.Id && detail.State?.Running &&
      !detail.State.Paused && detail.Config?.Labels?.[swarmOwner] === appName;
    const detail = await container.inspect({ abortSignal: signal });
    if (!isCurrent(detail)) return null;
    const started = Date.parse(detail.State.StartedAt);
    if (!Number.isFinite(started)) return null;

    const sockets = isolatedNetwork(detail) ? await readTaskSockets(container, detail.ExecIDs ?? [], signal) : null;
    signal.throwIfAborted();
    let evidence: ServicePortEvidence;
    if (sockets) {
      evidence = { sockets };
    } else {
      // Docker retains previous starts in a container's logs. Use the precise
      // StartedAt and discard partial snapshots rather than guessing from them.
      // The Engine accepts Unix seconds with an optional fractional part.
      const fraction = detail.State.StartedAt.match(/\.(\d{1,9})/)?.[1] ?? "0";
      const tail = await readLogTail(current.Id, `${Math.floor(started / 1000)}.${fraction}`, signal);
      if (tail.truncated || tail.lines.length === 0) return null;
      evidence = { logs: tail.lines };
    }
    const after = await container.inspect({ abortSignal: signal });
    if (!isCurrent(after) || after.State.StartedAt !== detail.State.StartedAt ||
        (sockets && (!isolatedNetwork(after) || after.HostConfig?.NetworkMode !== detail.HostConfig?.NetworkMode))) return null;
    return evidence;
  };
  const snapshot = withTimeout(read(), 5000, "Reading application port evidence").catch(() => null);
  pendingPortReads.set(appName, snapshot);
  try {
    return await snapshot;
  } finally {
    controller.abort();
    pendingPortReads.delete(appName);
  }
}

// --- runtime truth ----------------------------------------------------------
// Dokploy's applicationStatus/composeStatus is the LAST DEPLOY result — it
// stays "done" (shown as Running) even when the containers no longer exist
// (observed after a Docker Desktop VM reset). These helpers read what is
// actually running from the engine so the UI can tell the truth.

/** "checking": its containers run, but have not passed their first health check yet. */
export type RuntimeHealth = "running" | "degraded" | "checking" | "not-running";

/** What's actually on the engine for one service. */
export interface ServiceRuntime {
  health: RuntimeHealth;
  /** Containers currently in the "running" state. */
  running: number;
  /** Compose containers (any state), or the desired Swarm replica count. */
  total: number;
  /** Desired Swarm replicas; present even for an existing service scaled to zero. */
  desired?: number;
  /** A part of a stack that isn't running keeps crashing, and Docker starts it again each time. */
  restarting?: true;
  /** The parts of a stack that should run beside the others, but don't. One that is still starting is not among them. */
  missing?: string[];
}

export interface SwarmReplicas {
  running: number;
  desired: number;
  /** See RuntimeHealth. Swarm does not count such a replica as running. */
  checking?: boolean;
}

/** Container states grouped by owner, from one engine sweep. */
export interface RuntimeStates {
  /** Compose project or Swarm stack namespace -> local container states. "failed": ended with an error. Of Swarm only where a copy is missing. */
  compose: Map<string, string[]>;
  /** The same names -> the parts that should run, but don't. */
  missing: Map<string, string[]>;
  /** com.docker.swarm.service.name label -> container states, only where a copy is missing or the counts below are. */
  swarm: Map<string, string[]>;
  /** Manager-wide counts; undefined values mean the service omitted its summary. */
  swarmReplicas?: Map<string, SwarmReplicas | undefined>;
  /** Manager-wide counts summed across every service in a Swarm stack. */
  stackReplicas?: Map<string, SwarmReplicas | undefined>;
}

let runtimeRequest: Promise<RuntimeStates> | null = null;

/**
 * Share concurrent sweeps without retaining stale lifecycle data. Local
 * containers identify compose projects; manager summaries include Swarm
 * replicas on every worker and ignore historical task containers.
 */
export function listRuntimeStates(): Promise<RuntimeStates> {
  if (!runtimeRequest) {
    runtimeRequest = readRuntimeStates().finally(() => { runtimeRequest = null; });
  }
  return runtimeRequest;
}

/** After this time without a result of the health check, a service counts as not running. */
const HEALTH_CHECK_LIMIT_MS = 10 * 60_000;

/**
 * Looks at the containers since the last change to the service, such as a
 * deployment. One that has ended since then means that the app cannot start.
 */
function waitsForHealthCheck(containers: Docker.ContainerInfo[], changedAt?: string): boolean {
  const changed = Math.floor(Date.parse(changedAt ?? "") / 1000); // Docker creates containers with whole seconds
  const current = containers.filter((c) => c.Created >= changed);
  // Swarm takes a moment to count a replica after its health check has passed.
  const waiting = current.filter((c) => /\((?:health: starting|healthy)\)/.test(c.Status)
    && Date.now() - c.Created * 1000 < HEALTH_CHECK_LIMIT_MS);
  return waiting.length > 0 && current.every((c) => waiting.includes(c) || c.State === "created");
}

/** It ended by itself, without an error. */
const didItsWork = ({ Status }: Docker.ContainerInfo) => /^(?:Exited|Restarting) \(0\)/.test(Status ?? "");

/** A part of a stack that has done its work, and that Swarm was not asked to start again. */
function mayStayOff({ Spec: { Mode, TaskTemplate } = {} }: Docker.Service, containers: Docker.ContainerInfo[]): boolean {
  const once = Mode && !("Replicated" in Mode || "Global" in Mode);
  const { Condition = "any" } = (TaskTemplate as Docker.TaskSpec | undefined)?.RestartPolicy ?? {};
  const [newest] = [...containers].sort((a, b) => b.Created - a.Created);
  return (once || Condition !== "any") && !!newest && didItsWork(newest);
}

/** What the manager counts, unless it left that out. */
function replicasOf({ ServiceStatus: summary }: Docker.Service): SwarmReplicas | undefined {
  const valid = summary && Number.isSafeInteger(summary.RunningTasks) && summary.RunningTasks >= 0
    && Number.isSafeInteger(summary.DesiredTasks) && summary.DesiredTasks >= 0;
  return valid ? { running: summary.RunningTasks, desired: summary.DesiredTasks } : undefined;
}

async function readRuntimeStates(): Promise<RuntimeStates> {
  const controller = new AbortController();
  const { signal: abortSignal } = controller;
  const containersWith = (label: string, name?: string[]) => withTimeout(
    listContainers(docker, { all: true, filters: { label: [label], ...(name && { name }) }, abortSignal }), DOCKER_OP_TIMEOUT_MS, "runtime sweep");
  const servicesRead = withTimeout(docker.listServices({ status: true, abortSignal }), DOCKER_OP_TIMEOUT_MS, "Swarm runtime sweep").catch(() => undefined);
  // Docker takes its time for each container, and Swarm keeps many that have ended. They only matter where a copy is missing.
  const tasksRead = servicesRead.then((services) => {
    const short = services?.filter((service) => { const count = replicasOf(service); return !count || count.running < count.desired; });
    const names = short?.map(({ Spec }) => `^/${(Spec?.Name ?? "").replaceAll(".", "\\.")}\\.`);
    return names && !names.length ? [] : containersWith("com.docker.swarm.service.name", names);
  });
  const found = await Promise.all([containersWith("com.docker.compose.project"), tasksRead, servicesRead]).finally(() => controller.abort());
  const [containers, services] = [[...found[0], ...found[1]], found[2]];
  const compose = new Map<string, string[]>();
  const missing = new Map<string, string[]>();
  const swarm = new Map<string, string[]>();
  const push = (map: Map<string, string[]>, key: string, state: string) => {
    const list = map.get(key);
    if (list) list.push(state);
    else map.set(key, [state]);
  };
  for (const c of containers) {
    const labels = c.Labels ?? {};
    const state = (c.State ?? "").toLowerCase();
    const project = labels["com.docker.compose.project"];
    // One command that somebody ran with its settings is not a part of it.
    if (project && labels["com.docker.compose.oneoff"] !== "True") {
      const done = didItsWork(c);
      push(compose, project, state === "exited" && !done ? "failed" : state);
      if (!done && ["exited", "created", "restarting", "dead"].includes(state)) push(missing, project, labels["com.docker.compose.service"]);
    }
    const stack = labels["com.docker.stack.namespace"];
    if (stack && stack !== project) push(compose, stack, state);
    const swarmService = labels["com.docker.swarm.service.name"];
    if (swarmService) push(swarm, swarmService, state);
  }
  let swarmReplicas: RuntimeStates["swarmReplicas"];
  let stackReplicas: RuntimeStates["stackReplicas"];
  if (services) {
    swarmReplicas = new Map();
    stackReplicas = new Map();
    const parts = new Map<string, { name: string; replicas?: SwarmReplicas; off: boolean }[]>();
    for (const service of services) {
      const name = service.Spec?.Name;
      if (!name) continue;
      const replicas = replicasOf(service);
      const own = containers.filter((c) => c.Labels?.["com.docker.swarm.service.name"] === name);
      if (replicas?.running === 0 && waitsForHealthCheck(own, service.UpdatedAt)) replicas.checking = true;
      swarmReplicas.set(name, replicas);
      const stack = service.Spec?.Labels?.["com.docker.stack.namespace"];
      if (!stack) continue;
      const part = { name: name.replace(`${stack}_`, ""), replicas, off: replicas?.running === 0 && mayStayOff(service, own) };
      parts.set(stack, [...parts.get(stack) ?? [], part]);
    }
    for (const [stack, all] of parts) {
      // A stack of nothing but such helpers has ended.
      const lasting = all.some(({ off }) => !off) ? all.filter(({ off }) => !off) : all;
      // One unavailable summary makes the aggregate unknown, never a
      // misleading partial count that could mark a stack as stopped.
      stackReplicas.set(stack, lasting.map(({ replicas }) => replicas).reduce((sum, one) => sum && one && {
        running: sum.running + one.running, desired: sum.desired + one.desired, checking: sum.checking && one.checking,
      }));
      for (const { name, replicas, off } of lasting) if (!off && replicas && replicas.running < replicas.desired && !replicas.checking) push(missing, stack, name);
    }
  }
  return { compose, missing, swarm, swarmReplicas, stackReplicas };
}

/**
 * Collapse a compose stack's container states into a health verdict.
 * "created" or "restarting" containers mean the stack is wedged mid-start
 * (the Docker-Desktop-VM-reset signature) — degraded, not running. So does one
 * that failed. A one-shot helper that ended without an error beside running
 * siblings is normal, and nobody counts it.
 */
export function deriveComposeRuntime(states: string[]): ServiceRuntime {
  // One that is frozen, as for a copy of its files, goes on where it was.
  const running = states.filter((s) => s === "running" || s === "paused").length;
  if (running === 0) return { health: "not-running", running, total: states.length, ...(states.includes("restarting") && { restarting: true }) };
  const wedged = states.filter((s) => ["failed", "created", "restarting", "dead"].includes(s)).length;
  return { health: wedged ? "degraded" : "running", running, total: running + wedged };
}

/**
 * Swarm keeps exited task containers around after restarts/updates, so for
 * Swarm services only running tasks count; leftovers are not "degraded".
 */
export function deriveSwarmRuntime(states: string[], replicas?: SwarmReplicas): ServiceRuntime {
  if (replicas) {
    const { running, desired, checking } = replicas;
    const health = running === 0 ? checking ? "checking" : "not-running" : running < desired ? "degraded" : "running";
    return { health, running, total: desired, desired };
  }
  const running = states.filter((s) => s === "running").length;
  if (running > 0) return { health: "running", running, total: running };
  return { health: "not-running", running: 0, total: states.length };
}

/**
 * Demultiplex Docker's log/exec stream format from a fully-buffered response,
 * synchronously. The stream is a sequence of frames:
 *   byte 0     : stream type (0 stdin, 1 stdout, 2 stderr)
 *   bytes 1..3 : zero padding
 *   bytes 4..7 : big-endian uint32 payload length, then <length> payload bytes
 * TTY-enabled containers emit a raw, unframed stream instead; a non-frame header
 * is detected and the whole buffer is returned as raw text. Payload bytes are
 * concatenated and decoded once, so a multi-byte UTF-8 character split across
 * two frames survives.
 *
 * This replaces the previous stream-based demux, which called `out.end()` before
 * the async `modem.demuxStream` had written into `out` — a write-after-end that
 * both threw an unhandled stream error AND left the "end" promise unresolved, so
 * `readRecentLogs` never returned and the caller hung forever.
 */
export function demuxDockerFrames(buf: Buffer): string {
  const parts: Buffer[] = [];
  let off = 0;
  let framed = false;
  while (off + 8 <= buf.length) {
    const type = buf[off];
    if (type > 2 || buf[off + 1] !== 0 || buf[off + 2] !== 0 || buf[off + 3] !== 0) {
      // Not a valid frame header: raw TTY stream (if nothing parsed yet) or
      // trailing garbage after the last good frame.
      if (!framed) return buf.toString("utf8");
      break;
    }
    const len = buf.readUInt32BE(off + 4);
    const start = off + 8;
    const end = Math.min(start + len, buf.length);
    parts.push(buf.subarray(start, end));
    framed = true;
    off = start + len;
  }
  if (!framed) return buf.toString("utf8");
  return Buffer.concat(parts).toString("utf8");
}

const OWNERSHIP_LABELS = ["com.docker.swarm.service.name", "com.docker.stack.namespace", "com.docker.compose.project"];

/** Match exact ownership labels, falling back to legacy names only if unlabeled. */
export function matchServiceContainers(
  containers: Docker.ContainerInfo[],
  appName: string,
): Docker.ContainerInfo[] {
  if (!appName) return [];
  const owned = containers.filter((c) =>
    OWNERSHIP_LABELS.some((label) => c.Labels?.[label] === appName),
  );
  if (owned.length > 0) return owned;

  const escapedName = appName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const taskName = new RegExp(`^/?${escapedName}\\.\\d+\\.`);
  return containers.filter((c) =>
    OWNERSHIP_LABELS.every((label) => c.Labels?.[label] === undefined) &&
    c.Labels?.["com.docker.compose.service"] === undefined &&
    c.Names.some((name) => name.replace(/^\//, "") === appName || taskName.test(name)),
  );
}

/** The newest running container of an app. */
export async function findContainerId(appName: string): Promise<string | null> {
  return appName ? matchServiceContainers(await runningContainers(), appName)[0]?.Id ?? null : null;
}

const isUp = ({ State }: Docker.ContainerInfo) => ["running", "restarting", "paused"].includes(State);
const partOf = ({ Labels }: Docker.ContainerInfo) => appOf(Labels)?.part;

/** The containers that tell about an app: all that run, and of a part that doesn't run the one that ended last. */
export async function containersOf(appName: string): Promise<Docker.ContainerInfo[]> {
  if (!appName) return [];
  // Docker finds a few of them by their labels much faster than it lists them all.
  const labeled = await Promise.all(OWNERSHIP_LABELS.map((label) => withTimeout(
    listContainers(docker, { all: true, filters: { label: [`${label}=${appName}`] } }), DOCKER_OP_TIMEOUT_MS, "Listing the containers of an app")));
  const mine = labeled.flat();
  if (!mine.length) return matchServiceContainers(await runningContainers(), appName);
  const told = new Set(mine.filter(isUp).map(partOf));
  return mine.filter((one) => {
    if (isUp(one)) return true;
    // One that never started has nothing to say.
    if (one.State === "created" || told.has(partOf(one))) return false;
    return told.add(partOf(one));
  });
}

/** Those of these containers that belong to an app. If it has several parts, each comes with the name of its own. */
export function partsOf(containers: Docker.ContainerInfo[], appName: string): { id: string; part?: string; up: boolean; done: boolean }[] {
  const mine = matchServiceContainers(containers, appName);
  const several = new Set(mine.map(partOf)).size > 1;
  return mine.map((one) => ({ id: one.Id, part: (several && partOf(one)) || undefined, up: isUp(one), done: !isUp(one) && didItsWork(one) }));
}

/** On a busy computer this list takes Docker long. Whoever looks at many apps asks for it once and hands it on. */
export const runningContainers = (): Promise<Docker.ContainerInfo[]> =>
  withTimeout(listContainers(docker, { all: false }), DOCKER_OP_TIMEOUT_MS, "Listing the containers");

/** Read image metadata only from running containers with the exact owner label. */
export async function inspectServiceImages(
  appName: string,
  kind: ImageServiceKind,
): Promise<RunningServiceImage[]> {
  if (!appName) return [];
  const ownerLabel = kind === "compose"
    ? "com.docker.compose.project"
    : "com.docker.swarm.service.name";
  const containers = await withTimeout(
    listContainers(docker, { all: false, filters: { label: [`${ownerLabel}=${appName}`] } }),
    DOCKER_OP_TIMEOUT_MS,
    "Listing service images",
  );
  const images: RunningServiceImage[] = [];
  for (const container of containers) {
    if (container.Labels?.[ownerLabel] !== appName) continue;
    const inspected = await withTimeout(
      docker.getContainer(container.Id).inspect(),
      DOCKER_OP_TIMEOUT_MS,
      "Inspecting service container",
    );
    if (!inspected.State.Running || inspected.Config.Labels?.[ownerLabel] !== appName) continue;
    const image = await withTimeout(
      docker.getImage(inspected.Image).inspect(),
      DOCKER_OP_TIMEOUT_MS,
      "Inspecting service image",
    );
    images.push({
      image: inspected.Config.Image,
      repoDigests: image.RepoDigests ?? [],
      ...(kind === "compose" ? { serviceName: inspected.Config.Labels?.["com.docker.compose.service"] } : {}),
    });
  }
  return images;
}

export type LogLine = ExportLogLine;
const UNREADABLE = "(Docker can't read the log of this part.)";
const NOT_RUNNING = "(It isn't running right now.)";
const NO_ANSWER = "(Docker doesn't answer right now, so what comes can't be shown.)";
const LOOK_AGAIN_MS = 5_000;
/** No app writes more between two looks. Without a limit Docker would read a long log from its beginning each time. */
const BETWEEN_LOOKS = 1_000;

export interface FollowedLog {
  part?: string;
  /** Docker's time of the last line that was read. The reader writes it down, so that nothing is said twice. */
  last?: string;
  /** These lines were kept. The app itself is gone. */
  stored?: boolean;
  stream: NodeJS.ReadableStream;
  close: () => void;
}

/**
 * What an app wrote last, about `tail` lines, and what it writes from now on, until somebody ends it. Each of its
 * containers is a log of its own. One that stopped goes on when it runs again, and what starts later joins.
 * `kept`: what to show if there are no containers at all.
 */
export function followLogs(appName: string, tail: number, join: (log: FollowedLog) => void, kept: () => Promise<LogLine[]>): () => void {
  const logs = new Map<string, FollowedLog>(), open = new Set<string>();
  let begun = false, over = false, said: string[] = [], timer: NodeJS.Timeout | undefined;
  const say = (lines: LogLine[], about: Pick<FollowedLog, "part" | "stored">) => join({
    ...about, stream: Readable.from(lines.map(({ ts, text }) => Buffer.from(`${new Date(ts).toISOString()} ${text}\n`))), close: () => {},
  });

  const read = async (id: string, part: string | undefined, lines: number): Promise<boolean> => {
    const last = logs.get(id)?.last;
    open.add(id);
    try {
      const log: FollowedLog = { part, last, ...await followContainer(id, last ? { tail: BETWEEN_LOOKS, since: after(last) } : { tail: lines }) };
      log.stream.on("close", () => { open.delete(id); });
      logs.set(id, log);
      if (over) log.close();
      else join(log);
      return true;
    } catch (error) {
      open.delete(id);
      return wasRemoved(error);
    }
  };

  const look = async () => {
    let notes: { text: string; part?: string }[];
    try {
      const parts = partsOf(await containersOf(appName), appName);
      const stored = begun || parts.length ? [] : await kept().catch(() => []);
      if (over) return;
      if (stored.length) say(stored, { stored: true });
      const news = parts.filter(({ id }) => !open.has(id));
      const lines = begun ? tail : Math.ceil(tail / parts.length);
      begun = true;
      const couldRead = await Promise.all(news.map(({ id, part }) => read(id, part, lines)));
      for (const id of logs.keys()) if (!open.has(id) && !parts.some((one) => one.id === id)) logs.delete(id);
      const off = parts.some(({ up }) => up) ? parts.filter(({ up, done }) => !up && !done) : [{ part: undefined }];
      notes = [...off.map(({ part }) => ({ text: NOT_RUNNING, part })), ...news.filter((_, at) => !couldRead[at]).map(({ part }) => ({ text: UNREADABLE, part }))];
    } catch {
      notes = [{ text: NO_ANSWER }];
    }
    if (over) return;
    const before = said;
    said = notes.map(({ text, part }) => `${part} ${text}`);
    for (const [at, { text, part }] of notes.entries()) if (!before.includes(said[at])) say([{ ts: Date.now(), text }], { part });
    timer = setTimeout(look, LOOK_AGAIN_MS);
  };
  void look();
  return () => {
    over = true;
    clearTimeout(timer);
    for (const log of logs.values()) log.close();
  };
}

/** The moment after this one, as Docker wants to have it. */
function after(stamp: string): string {
  const nanos = Number(/\.(\d+)/.exec(stamp)?.[1].padEnd(9, "0") ?? 0) + 1;
  return `${Math.floor(Date.parse(stamp) / 1000) + Math.floor(nanos / 1e9)}.${String(nanos % 1e9).padStart(9, "0")}`;
}

async function followContainer(id: string, from: { tail: number; since?: string }): Promise<Pick<FollowedLog, "stream" | "close">> {
  const container = docker.getContainer(id);
  const { Config } = await withTimeout(container.inspect(), DOCKER_OP_TIMEOUT_MS, "Inspecting a container");
  const opening = container.logs({ follow: true, stdout: true, stderr: true, timestamps: true, ...from }) as unknown as Promise<Duplex>;
  const raw = await withTimeout(opening, DOCKER_OP_TIMEOUT_MS, "Opening a log").catch((error) => {
    opening.then((late) => late.destroy(), () => {});
    throw error;
  });

  // Demux Docker's multiplexed stream into a single text stream. A program with
  // a terminal of its own has only one, and that is plain.
  const out = new PassThrough();
  if (Config.Tty) raw.on("data", (piece) => out.write(piece));
  else container.modem.demuxStream(raw, out, out);
  // Neither of the two waits for a slow reader by itself.
  raw.on("data", () => {
    if (!out.writableNeedDrain) return;
    raw.pause();
    out.once("drain", () => raw.resume());
  });
  raw.on("end", () => out.end());
  raw.on("close", () => out.end());
  raw.on("error", (e: Error) => out.destroy(e));
  return { stream: out, close: () => { raw.destroy(); } };
}

export interface Sample {
  ts: number;
  cpu: number; // percent
  memUsed: number; // bytes
  memLimit: number; // bytes
  memPct: number; // percent
}

export interface ServiceStats {
  status: "running" | "not-running" | "unavailable";
  sample: ContainerSample | null;
  containers: number;
}

// Leave headroom for authorization timing differences between five-second polls.
const STATS_TTL_MS = 4_500;
const STATS_CONCURRENCY = 4;
const statsCache = new Map<string, { at: number; value: ServiceStats }>();
const statsInFlight = new Map<string, Promise<ServiceStats>>();
let activeStatsReads = 0;
const queuedStatsReads: (() => void)[] = [];

/** Bound both the wait and the socket call, without releasing a still-busy slot. */
function statsRead<T>(read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      const queued = queuedStatsReads.indexOf(run);
      if (queued !== -1) queuedStatsReads.splice(queued, 1);
      reject(new DockerTimeoutError("Service metrics read timed out"));
    }, DOCKER_OP_TIMEOUT_MS);
    const run = () => {
      activeStatsReads++;
      Promise.resolve()
        .then(() => read(controller.signal))
        .then(resolve, reject)
        .finally(() => {
          clearTimeout(timer);
          activeStatsReads--;
          queuedStatsReads.shift()?.();
        });
    };
    if (activeStatsReads < STATS_CONCURRENCY) run();
    else queuedStatsReads.push(run);
  });
}

/** One that waits for its next start uses nothing. Docker has no numbers of it, which would hide those of the others. */
const measurable = (containers: Docker.ContainerInfo[], appName: string) => matchServiceContainers(containers.filter(({ State }) => State === "running"), appName);

/** For Docker, a container without a limit may use all the memory of this computer. Several of them can't use it twice. */
const together = (samples: ContainerSample[]): ContainerSample => sumContainerSamples(samples, undefined, totalmem());

/** Read only: GET container list and GET stats?stream=false for owned services. */
export async function readServiceStats(appName: string, allowed: Set<string>): Promise<ServiceStats> {
  const unavailable: ServiceStats = { status: "unavailable", sample: null, containers: 0 };
  // Check before either cache: an authorized caller must never warm access for
  // another user whose workspace does not contain the service.
  if (!appName || !allowed.has(appName)) return unavailable;
  const now = Date.now();
  for (const [key, entry] of statsCache) {
    if (now - entry.at >= STATS_TTL_MS) statsCache.delete(key);
  }
  const cached = statsCache.get(appName);
  if (cached) return cached.value;
  const pending = statsInFlight.get(appName);
  if (pending) return pending;

  const read = async (): Promise<ServiceStats> => {
    let containers = 0;
    try {
      const listed = await statsRead((abortSignal) =>
        listContainers(docker, { all: false, abortSignal }),
      );
      const running = measurable(listed, appName);
      containers = running.length;
      if (!containers) return { status: "not-running", sample: null, containers: 0 };
      const samples = await Promise.all(running.map((container) =>
        statsRead(async (abortSignal) => {
          const options = { stream: false as const, abortSignal };
          const stats = await docker.getContainer(container.Id).stats(options);
          return toContainerSample(stats);
        }),
      ));
      return { status: "running", sample: together(samples), containers };
    } catch {
      // A missing container or failed read must not masquerade as a partial sum.
      return { status: "unavailable", sample: null, containers };
    }
  };
  const request = read().then((value) => {
    if (statsCache.size >= 200) statsCache.delete(statsCache.keys().next().value!);
    statsCache.set(appName, { at: now, value });
    return value;
  }).finally(() => statsInFlight.delete(appName));
  statsInFlight.set(appName, request);
  return request;
}

function toSample(s: Docker.ContainerStats): Sample {
  const cpuDelta = s.cpu_stats.cpu_usage.total_usage - s.precpu_stats.cpu_usage.total_usage;
  const sysDelta = (s.cpu_stats.system_cpu_usage ?? 0) - (s.precpu_stats.system_cpu_usage ?? 0);
  const cpus =
    s.cpu_stats.online_cpus || s.cpu_stats.cpu_usage.percpu_usage?.length || 1;
  const cpu = sysDelta > 0 && cpuDelta > 0 ? (cpuDelta / sysDelta) * cpus * 100 : 0;

  // Files that Linux only keeps in memory as long as nobody needs the room. Each cgroup version has its own word.
  const { inactive_file, total_inactive_file, cache } = (s.memory_stats.stats ?? {}) as Record<string, number | undefined>;
  const memUsed = Math.max(0, (s.memory_stats.usage ?? 0) - (total_inactive_file ?? inactive_file ?? cache ?? 0));
  const memLimit = s.memory_stats.limit ?? 0;
  const memPct = memLimit > 0 ? (memUsed / memLimit) * 100 : 0;

  return { ts: Date.now(), cpu: Math.round(cpu * 100) / 100, memUsed, memLimit, memPct };
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  truncated: boolean;
}

/**
 * Run a single command inside a container (non-interactive) and return its
 * captured output. Strings run via `sh -c` so pipes and builtins work; an argv
 * array runs directly, including in images without a shell.
 * `Tty:false` keeps stdout/stderr on Docker's
 * multiplexed frame format so we can demux them apart. Output is capped and the
 * exec is abandoned after `timeoutMs` to bound a runaway command.
 *
 * Returns null when the appName resolves to no running container. Callers are
 * responsible for the security check (only exec into Dokploy-managed services);
 * this helper trusts its inputs.
 */
export async function runExec(
  appName: string,
  command: string | string[],
  opts: { timeoutMs?: number; maxBytes?: number } = {}
): Promise<ExecResult | null> {
  const id = await findContainerId(appName);
  if (!id) return null;
  const { timeoutMs = 15_000, maxBytes = 1_000_000 } = opts;
  const container = docker.getContainer(id);

  const exec = await withTimeout(
    container.exec({
      Cmd: Array.isArray(command) ? command : ["sh", "-c", command],
      AttachStdin: false,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
    }),
    DOCKER_OP_TIMEOUT_MS,
    `Creating exec in ${appName}`,
  );
  const stream: Duplex = await withTimeout(
    exec.start({ hijack: true, stdin: false }),
    DOCKER_OP_TIMEOUT_MS,
    `Starting exec in ${appName}`,
  );

  const outS = new PassThrough();
  const errS = new PassThrough();
  container.modem.demuxStream(stream, outS, errS);

  let stdout = "";
  let stderr = "";
  let total = 0;
  let truncated = false;
  const collect = (s: NodeJS.ReadableStream, append: (t: string) => void) =>
    s.on("data", (c: Buffer) => {
      if (total >= maxBytes) {
        truncated = true;
        return;
      }
      total += c.length;
      append(c.toString("utf8"));
    });
  collect(outS, (t) => (stdout += t));
  collect(errS, (t) => (stderr += t));

  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      truncated = true;
      try {
        stream.destroy();
      } catch {
        /* ignore */
      }
      finish();
    }, timeoutMs);
    stream.on("end", finish);
    stream.on("close", finish);
    stream.on("error", finish);
  });

  let exitCode: number | null = null;
  try {
    exitCode = (await withTimeout(exec.inspect(), DOCKER_OP_TIMEOUT_MS, `Inspecting exec in ${appName}`)).ExitCode ?? null;
  } catch {
    /* exec/container already gone, or inspect timed out */
  }

  return { stdout, stderr, exitCode, truncated };
}

export { toSample };

// --- one-shot reads for the server-side collector ---------------------------
// The streaming helpers above power the live SSE tabs. The collector samples
// periodically for every known service (tab open or not), so it needs a single
// read rather than a long-lived stream.

/** What all containers of an app use together right now. Null: none runs, or Docker doesn't know it of all. */
export async function sampleStatsOnce(appName: string, running: Docker.ContainerInfo[]): Promise<Sample | null> {
  const mine = measurable(running, appName);
  if (!mine.length) return null;
  // stream:false returns one stats object with precpu_stats populated, so the
  // CPU delta is meaningful. Docker takes a second or two for that, however many are asked at once.
  const samples = await Promise.all(mine.map(async ({ Id }) =>
    toContainerSample(await withTimeout(docker.getContainer(Id).stats({ stream: false }), DOCKER_OP_TIMEOUT_MS, `Sampling stats for ${appName}`))));
  const { ts, cpu, memUsed, memLimit, memPct } = together(samples);
  return cpu === null || memUsed === null || memLimit === null || memPct === null ? null : { ts, cpu, memUsed, memLimit, memPct };
}

/** Run this many copies of a service. */
export async function scaleService(appName: string, replicas: number): Promise<void> {
  const service = docker.getService(appName);
  const { Version, Spec } = await withTimeout(service.inspect(), DOCKER_OP_TIMEOUT_MS, "Reading the service");
  if (!Spec?.Mode?.Replicated || Spec.Mode.Replicated.Replicas === replicas) return;
  // Without _query and _body, dockerode also puts the app's variables into the address.
  await withTimeout(
    service.update({ _query: { version: Version.Index }, _body: { ...Spec, Mode: { Replicated: { Replicas: replicas } } } }),
    DOCKER_OP_TIMEOUT_MS, "Starting all copies",
  );
}

/**
 * All versions of an app that is built here have the same image name, and an image that lost its name is gone. So when a new
 * version ends at its start, Docker "goes back" to the new one again. This holds the image from now under a second name.
 * The answer lets go of it, with `back` only after it has its old name again: then Docker's next try starts that one.
 */
export async function holdImage(appName: string): Promise<(back: boolean) => Promise<void>> {
  const held = docker.getImage(`${appName}:before`);
  const name = (image: Docker.Image, tag: string) => withTimeout(image.tag({ repo: appName, tag }), DOCKER_OP_TIMEOUT_MS, "Naming the image");
  // An app that isn't built here has none.
  const isHeld = await name(docker.getImage(`${appName}:latest`), "before").then(() => true, () => false);
  return async (back) => {
    if (!isHeld) return;
    if (back) await name(held, "latest");
    await withTimeout(held.remove({ force: true }), DOCKER_OP_TIMEOUT_MS, "Letting the image go");
  };
}

/** The image of a service once Docker has finished its update. If the new one didn't start, that's the old one again. */
export async function imageAfterUpdate(appName: string): Promise<string | undefined> {
  const service = docker.getService(appName);
  let started = false;
  for (const from = Date.now(); ; await new Promise((resolve) => setTimeout(resolve, 1000))) {
    const { Spec, UpdateStatus } = await withTimeout(service.inspect(), DOCKER_OP_TIMEOUT_MS, "Reading the service");
    const waited = Date.now() - from;
    const state = UpdateStatus?.State;
    // During rollback_started the spec can still point at the failed image.
    // A paused or timed-out update provides no evidence of a completed rollback.
    if (state === "updating" || state === "rollback_started") started = true;
    // Docker sets the state a moment after an update, and never for a service that was stopped.
    if (state === "completed" || state === "rollback_completed" || (!state && !started && waited > 5_000)) {
      return Spec?.TaskTemplate?.ContainerSpec?.Image;
    }
    if (state === "paused" || state === "rollback_paused" || waited >= 60_000) return undefined;
  }
}

/** Another running service that has one of these ports of the server. */
export async function findPortOwner(
  appName: string,
  ports: readonly { publishedPort?: number; protocol?: string }[],
): Promise<{ port: number; owner: string } | null> {
  const controller = new AbortController();
  try {
    const services = await withTimeout(
      docker.listServices({ status: true, abortSignal: controller.signal }), DOCKER_OP_TIMEOUT_MS, "Looking for a used port",
    );
    for (const { Spec, ServiceStatus, Endpoint } of services) {
      if (!Spec?.Name || Spec.Name === appName || !ServiceStatus?.RunningTasks) continue;
      const taken = ports.find(({ publishedPort, protocol = "tcp" }) =>
        publishedPort && Endpoint?.Ports?.some((port) => port.PublishedPort === publishedPort && port.Protocol === protocol));
      if (taken?.publishedPort) return { port: taken.publishedPort, owner: Spec.Name };
    }
    return null;
  } finally {
    controller.abort();
  }
}

/** Inspect only the exact authorized local Swarm service; no mutation or env output. */
export async function readCurrentSwarmConfiguration(
  appName: string,
  allowed: Set<string>,
  signal?: AbortSignal,
): Promise<CurrentSwarmConfiguration | null> {
  if (!allowed.has(appName) || appName.length > 256 || !/^[a-zA-Z0-9][\w.-]*$/.test(appName)) return null;
  if (signal?.aborted) throw new Error("Configuration read canceled.");
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const inspection: unknown = await withTimeout(
      docker.getService(appName).inspect({ abortSignal: controller.signal }),
      DOCKER_OP_TIMEOUT_MS,
      "Reading current Swarm configuration",
    );
    return normalizeCurrentSwarmConfiguration(inspection, appName);
  } catch (error) {
    // A service may not exist before its first successful rollout.
    if (error && typeof error === "object" && "statusCode" in error && error.statusCode === 404) return null;
    throw error;
  } finally {
    controller.abort();
    signal?.removeEventListener("abort", cancel);
  }
}

/** What an app wrote last, oldest first: up to `tail` lines of each of its containers, or of these. */
export async function readRecentLogs(appName: string, tail = 200, allowed?: Set<string>, containers?: Docker.ContainerInfo[]): Promise<LogLine[]> {
  if (!appName || (allowed && !allowed.has(appName))) return [];
  const parts = partsOf(containers ?? await containersOf(appName), appName);
  const logs = await Promise.all(parts.map(async ({ id, part }) => {
    let lines: LogLine[];
    try {
      // follow:false returns the whole log slice as one Buffer, so we demux it
      // synchronously, retaining stdout/stderr, rather than through a stream. The
      // daemon call is bounded so a wedged container can't hang the caller.
      const read = docker.getContainer(id).logs({ follow: false, stdout: true, stderr: true, tail, timestamps: true });
      const buf = await withTimeout(read, DOCKER_OP_TIMEOUT_MS, `Reading logs for ${appName}`);
      lines = parseDockerLogLines(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
    } catch (error) {
      if (wasRemoved(error)) return [];
      if (parts.length === 1) throw error;
      lines = [{ ts: Date.now(), text: UNREADABLE }];
    }
    return part ? lines.map((line) => ({ ...line, part })) : lines;
  }));
  return logs.flat().sort((a, b) => a.ts - b.ts);
}

/** Docker removes old containers at any time, also while their logs are read. */
const wasRemoved = (error: unknown): boolean => [404, 409].includes((error as { statusCode?: number }).statusCode ?? 0);
function skipRemoved(error: unknown): null {
  if (!wasRemoved(error)) throw error;
  return null;
}

/** Read retained tasks from one deployment, including exited and failed tasks. */
export async function readDeploymentRuntimeLogs(
  appName: string,
  window: DeploymentRuntimeWindow,
  allowed: Set<string>,
  signal?: AbortSignal,
): Promise<{ lines: LogLine[]; containers: number; truncated: boolean; secrets?: string[] }> {
  const empty = { lines: [], containers: 0, truncated: false };
  if (!appName || !allowed.has(appName) || !Number.isFinite(window.since)) return empty;
  if (signal?.aborted) throw new Error("Log read canceled.");
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    return await withTimeout((async () => {
      const listed = await listContainers(docker, { all: true, abortSignal: controller.signal });
      const candidates = matchServiceContainers(listed, appName)
        // Docker's list rounds creation times to seconds; inspect below checks
        // exact timestamps so an older task in the same second cannot slip in.
        .filter((container) => container.Created * 1000 >= Math.floor(window.since / 1000) * 1000 &&
          (window.containersUntil === null || container.Created * 1000 < window.containersUntil))
        .sort((a, b) => b.Created - a.Created);
      // Oldest first, so that newer containers can use what older ones leave.
      const selected = candidates.slice(0, DEPLOYMENT_RUNTIME_CONTAINER_LIMIT).reverse();
      let bytesLeft = DEPLOYMENT_RUNTIME_BYTE_LIMIT;
      const allLines: LogLine[] = [];
      const secrets = new Set<string>();
      let containers = 0;
      let truncated = candidates.length > selected.length;

      // A small sequential batch bounds socket work and shares one overall
      // deadline. No collector history or current-container fallback is used.
      for (const [index, candidate] of selected.entries()) {
        if (controller.signal.aborted) throw new Error("Log read canceled.");
        const info = await docker.getContainer(candidate.Id).inspect({ abortSignal: controller.signal }).catch(skipRemoved);
        if (!info || !containerInDeploymentWindow(info.Created, window)) continue;
        const now = { Names: [info.Name], Labels: info.Config?.Labels ?? {} };
        if (!matchServiceContainers([{ ...candidate, ...now, Labels: trueLabels(now) }], appName).length) continue;
        // A historical deployment can have different variables from today's
        // service, and shared references are resolved only in the task env.
        // These values stay server-side and are used solely for redaction.
        for (const value of environmentLogSecrets(info.Config?.Env ?? [])) secrets.add(value);
        const byteLimit = Math.floor(bytesLeft / (selected.length - index));
        const read = async (tail: number) => {
          const raw = await new Promise<Duplex>((resolve, reject) => {
            // Keep the finite read as a stream so a single enormous log line can
            // never force dockerode to buffer an unbounded response in memory.
            docker.modem.dial({
              path: `/containers/${encodeURIComponent(candidate.Id)}/logs?`,
              method: "GET",
              isStream: true,
              abortSignal: controller.signal,
              options: {
                follow: false,
                stdout: true,
                stderr: true,
                timestamps: true,
                tail,
                since: Math.floor(window.since / 1000),
                ...(window.until === null ? {} : { until: Math.ceil(window.until / 1000) }),
              },
              statusCodes: { 200: true, 404: "container unavailable", 500: "log read failed" },
            }, (error, data) => {
              if (error) reject(error);
              else resolve(data as Duplex);
            });
          });
          return readBoundedLogStream(raw, byteLimit, controller.signal);
        };
        // Docker needs seconds to send thousands of long lines, and the newest ones can be enough.
        let slice = await read(DEPLOYMENT_RUNTIME_LINE_LIMIT / 10).catch(skipRemoved);
        if (slice && !slice.full) slice = await read(DEPLOYMENT_RUNTIME_LINE_LIMIT).catch(skipRemoved);
        if (!slice) continue;
        containers++;
        bytesLeft -= slice.bytes.length;
        allLines.push(...parseDockerLogLines(slice.bytes, NaN));
        truncated ||= slice.truncated;
      }
      truncated ||= allLines.length > DEPLOYMENT_RUNTIME_LINE_LIMIT;
      return {
        lines: scopeDeploymentRuntimeLines(allLines, window), containers, truncated,
        ...(secrets.size ? { secrets: [...secrets] } : {}),
      };
    })(), DOCKER_OP_TIMEOUT_MS, "Reading deployment runtime logs");
  } finally {
    controller.abort();
    signal?.removeEventListener("abort", cancel);
  }
}

/** Read a finite log to its end, and keep the newest whole lines that fit into maxBytes.
 * A line that doesn't fit on its own is left out, so that it can't push out the others.
 * Full means that there is no room for older lines. The oldest line doesn't tell that:
 * it can be the rest of one that is left out. */
function readBoundedLogStream(
  stream: Duplex,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ bytes: Buffer; truncated: boolean; full: boolean }> {
  return new Promise((resolve, reject) => {
    const lines: Buffer[] = [];
    // A long line comes in pieces, and those of stdout and stderr can be mixed.
    const unfinished = [0, 1, 2].map(() => ({ pieces: [] as Buffer[], length: 0 }));
    let unread: Buffer = Buffer.alloc(0);
    let tty: boolean | undefined;
    let length = 0;
    let truncated = false;
    let dropped = 0;
    let done = false;
    const endLine = (line: (typeof unfinished)[number]) => {
      if (line.length <= maxBytes) {
        lines.push(Buffer.concat(line.pieces));
        length += line.length;
      } else truncated = true;
      line.pieces = [];
      line.length = 0;
      while (length > maxBytes) {
        length -= lines.shift()!.length;
        dropped++;
      }
    };
    const finish = (error?: Error) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else {
        unfinished.forEach(endLine);
        resolve({ bytes: Buffer.concat(lines), truncated: truncated || dropped > 0, full: dropped > 1 });
      }
      stream.destroy();
    };
    const abort = () => finish(new Error("Log read canceled."));
    signal.addEventListener("abort", abort, { once: true });
    stream.on("data", (chunk: Buffer) => {
      unread = Buffer.concat([unread, chunk]);
      tty ??= unread[0] > 3; // Without frames, a log starts with the first digit of a time.
      while (unread.length >= (tty ? 1 : 8)) {
        const end = tty ? unread.indexOf(10) + 1 || unread.length : 8 + unread.readUInt32BE(4);
        if (end > unread.length) break;
        const piece = unread.subarray(0, end);
        unread = unread.subarray(end);
        const line = unfinished[tty ? 0 : piece[0]];
        if (!line) continue; // Docker's own message, not the container's.
        line.length += end;
        if (line.length > maxBytes) line.pieces = [];
        else line.pieces.push(piece);
        if (piece.at(-1) === 10) endLine(line);
      }
    });
    stream.on("end", () => finish());
    stream.on("close", () => finish(stream.readableEnded ? undefined : new Error("Log stream closed before completion.")));
    stream.on("error", finish);
    if (signal.aborted) abort();
  });
}

// --- Postgres data browser (Data tab) ---------------------------------------
// The Data tab runs read-only SQL against a service's Postgres by docker-exec'ing
// `psql` inside the target container — the same dockerode socket the logs/console
// tabs use. No external Postgres connection and no credentials from the user: we
// connect over the container's local socket as its own POSTGRES_USER/DB (read
// from the container env), so it inherits the image's default `trust` local auth.

/** A running Postgres container backing a Dokploy service. */
export interface PgContainer {
  /** Stable-within-a-session key the client echoes back to pick this target
   *  (the container name). Re-resolved to a live id on each request. */
  key: string;
  /** Container id (server-side only; never sent to the client). */
  id: string;
  /** Container name, e.g. "umami-…-db-1" or "postgres-….1.<taskid>". */
  name: string;
  /** Image ref, e.g. "postgres:16-alpine". */
  image: string;
}

/**
 * List the running Postgres containers that belong to a Dokploy service
 * `appName`. This covers BOTH data models the Data tab supports:
 *   - a Dokploy-managed Postgres database (its single Swarm task container,
 *     service-name label equal to appName, image `postgres:*`), and
 *   - Postgres containers inside a compose stack (the stack's containers share
 *     compose-project or stack-namespace label equal to appName; we keep only
 *     postgres-imaged containers).
 * Unlabeled legacy containers must have an exact name or Swarm task name match.
 *
 * Callers MUST have already validated `appName` against the user's known
 * Dokploy services (see knownAppNames) — this helper trusts its input, exactly
 * like runExec.
 */
export async function listPgContainers(appName: string): Promise<PgContainer[]> {
  if (!appName) return [];
  const containers = await withTimeout(
    listContainers(docker, { all: false }),
    DOCKER_OP_TIMEOUT_MS,
    `Listing postgres containers for ${appName}`,
  );
  return matchServiceContainers(containers, appName)
    .filter((c) => /postgres/i.test(c.Image))
    .map((c) => {
      const name = (c.Names[0] ?? "").replace(/^\//, "");
      return { key: name, id: c.Id, name, image: c.Image };
    });
}

/** The connection identity psql should use, resolved from a container's env. */
export interface PgIdentity {
  user: string;
  db: string;
  /** POSTGRES_PASSWORD if the image sets one; passed via PGPASSWORD so
   *  password-auth images work too. Undefined for trust-only images. */
  password?: string;
}

/** Read POSTGRES_USER / POSTGRES_DB / POSTGRES_PASSWORD from a container's env. */
export async function inspectPgIdentity(id: string): Promise<PgIdentity> {
  const info = await withTimeout(
    docker.getContainer(id).inspect(),
    DOCKER_OP_TIMEOUT_MS,
    `Inspecting postgres env for ${id}`,
  );
  const env = info.Config?.Env ?? [];
  const read = (k: string): string | undefined => {
    const hit = env.find((e) => e.startsWith(`${k}=`));
    return hit ? hit.slice(k.length + 1) : undefined;
  };
  // Postgres image conventions: POSTGRES_USER defaults to "postgres", and when
  // POSTGRES_DB is unset the default database is named after the user.
  const user = read("POSTGRES_USER") || "postgres";
  const db = read("POSTGRES_DB") || user;
  const password = read("POSTGRES_PASSWORD") || undefined;
  return { user, db, password };
}

export interface PsqlResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  truncated: boolean;
}

/**
 * Run one psql invocation inside a Postgres container and capture its output.
 *
 * Read-only SQL is passed as one `--command` argument, prefixed with a SQL
 * comment so psql always sends it to the server, never interpreting meta-commands.
 * PGOPTIONS makes transactions read-only without adding command tags to the CSV;
 * standard_conforming_strings matches the classifier's literal handling. `-X`
 * prevents psqlrc from overriding these settings. Write mode keeps using stdin.
 * Neither path uses a shell. psql runs in `--csv` mode
 * with `ON_ERROR_STOP=1` (so a SQL error exits non-zero) and a distinctive null
 * marker so the parser can tell SQL NULL from an empty string. `-w` prevents a
 * password prompt from silently consuming the SQL on stdin; PGPASSWORD (from the
 * container's own env) covers password-auth images.
 *
 * In write mode we DON'T half-close stdin to signal end-of-input: over a Windows
 * named pipe (Docker Desktop) the FIN races the data flush, so psql can see an
 * empty stdin and exit 0 with no output. Instead we end input with `\n;\n\q\n`:
 * the `;` completes the trailing statement (so a missing final semicolon still
 * runs) and psql's `\q` makes it exit cleanly. An unterminated string/comment
 * therefore never reaches `\q`; that case is caught by the timeout below, which
 * leaves ExitCode null so the caller reports it as "did not complete".
 *
 * Returns null when the container id no longer resolves to a running container.
 */
export async function runPsqlCsv(
  target: { id: string; identity: PgIdentity },
  sql: string,
  opts: { timeoutMs?: number; maxBytes?: number; nullMarker: string; readOnly?: boolean },
): Promise<PsqlResult | null> {
  const { timeoutMs = 20_000, maxBytes = 5_000_000, nullMarker, readOnly = true } = opts;
  const container = docker.getContainer(target.id);
  const { user, db, password } = target.identity;

  const exec = await withTimeout(
    container.exec({
      // SQL in read-only mode is a single argument, never shell-interpolated.
      Cmd: [
        "psql",
        "-U",
        user,
        "-d",
        db,
        "--csv",
        "-w",
        "-v",
        "ON_ERROR_STOP=1",
        "-P",
        `null=${nullMarker}`,
        ...(readOnly ? ["-X", "--command", `/* Read-only query */\n${sql}`] : []),
      ],
      Env: [
        ...(password ? [`PGPASSWORD=${password}`] : []),
        ...(readOnly
          ? ["PGOPTIONS=-c default_transaction_read_only=on -c standard_conforming_strings=on"]
          : []),
      ],
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
    }),
    DOCKER_OP_TIMEOUT_MS,
    `Creating psql exec in ${target.id}`,
  );
  const stream: Duplex = await withTimeout(
    exec.start({ hijack: true, stdin: true }),
    DOCKER_OP_TIMEOUT_MS,
    `Starting psql exec in ${target.id}`,
  );

  const outS = new PassThrough();
  const errS = new PassThrough();
  container.modem.demuxStream(stream, outS, errS);

  let stdout = "";
  let stderr = "";
  let total = 0;
  let truncated = false;
  const collect = (s: NodeJS.ReadableStream, append: (t: string) => void) =>
    s.on("data", (c: Buffer) => {
      if (total >= maxBytes) {
        truncated = true;
        return;
      }
      total += c.length;
      append(c.toString("utf8"));
    });
  collect(outS, (t) => (stdout += t));
  collect(errS, (t) => (stderr += t));

  // Write mode uses a terminator + `\q` rather than half-closing stdin (see above).
  // Read-only mode exits after --command, without interpreting any input as psql.
  if (!readOnly) stream.write(Buffer.from(`${sql}\n;\n\\q\n`, "utf8"));

  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      truncated = true;
      try {
        stream.destroy();
      } catch {
        /* ignore */
      }
      finish();
    }, timeoutMs);
    stream.on("end", finish);
    stream.on("close", finish);
    stream.on("error", finish);
  });

  let exitCode: number | null = null;
  try {
    exitCode =
      (await withTimeout(exec.inspect(), DOCKER_OP_TIMEOUT_MS, `Inspecting psql exec`)).ExitCode ??
      null;
  } catch {
    /* exec/container already gone, or inspect timed out */
  }

  return { stdout, stderr, exitCode, truncated };
}
