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
import { addAbortSignal, type Duplex } from "node:stream";
import type { DockerVolumeUsage } from "./volume-usage";
import { parseDockerLogLines, type LogStream } from "./log-export";
import { environmentLogSecrets, isSecretLogKey } from "./log-secret-policy";
import { ownsContextContainer } from "./context-graph/ownership";
import { secretFragments } from "./context-graph/secret-fragments";
import type { ImageServiceKind, RunningServiceImage } from "./image-update";
import { sumContainerSamples, toContainerSample, type ContainerSample } from "./container-stats";
import { readRegistryImageExposedPorts } from "./image-exposed-ports";
import { parseImageReference } from "./image-ref";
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
    const containers = await docker.listContainers({
      all: false, filters: { label: [`${swarmOwner}=${appName}`] }, abortSignal: signal,
    });
    const current = containers.filter((item) => item.Labels?.[swarmOwner] === appName &&
      ownsContextContainer(item.Labels, appName) && item.State === "running")
      .sort((a, b) => b.Created - a.Created)[0];
    signal.throwIfAborted();
    if (!current) return null;
    const container = docker.getContainer(current.Id);
    const isCurrent = (detail: Docker.ContainerInspectInfo) => detail.Id === current.Id && detail.State?.Running &&
      !detail.State.Paused && detail.Config?.Labels?.[swarmOwner] === appName && ownsContextContainer(detail.Config.Labels, appName);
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
}

export interface SwarmReplicas {
  running: number;
  desired: number;
  /** In a stack, each member must supply its own replicas. */
  verified?: number;
  /** See RuntimeHealth. Swarm does not count such a replica as running. */
  checking?: boolean;
}

/** Container states grouped by owner, from one engine sweep. */
export interface RuntimeStates {
  /** Compose project -> local container states, excluding one-off runs. */
  compose: Map<string, string[]>;
  /** Stack namespace -> states of its member services only. */
  stack: Map<string, string[]>;
  /** com.docker.swarm.service.name label -> container states. */
  swarm: Map<string, string[]>;
  /** Manager-wide counts; undefined values mean the service omitted its summary. */
  swarmReplicas?: Map<string, SwarmReplicas | undefined>;
  /** Manager-wide counts summed across every service in a Swarm stack. */
  stackReplicas?: Map<string, SwarmReplicas | undefined>;
}

let runtimeRequest: Promise<RuntimeStates> | null = null;

/**
 * Share concurrent sweeps without retaining stale lifecycle data. Local
 * containers identify Compose projects. Swarm summaries are reconciled with
 * current local containers before use.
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
function waitsForHealthCheck(containers: Docker.ContainerInfo[], starts: Map<string, number>, changedAt?: string): boolean {
  const changed = Math.floor(Date.parse(changedAt ?? "") / 1000); // Docker creates containers with whole seconds
  const current = containers.filter((c) => (starts.get(c.Id) ?? c.Created * 1000) >= changed * 1000);
  // Swarm takes a moment to count a replica after its health check has passed.
  const waiting = current.filter((c) => c.State === "running" && (runtimeState(c, starts) === "checking" ||
    (/\(healthy\)/.test(c.Status) && Date.now() - c.Created * 1000 < HEALTH_CHECK_LIMIT_MS)));
  return waiting.length > 0 && current.every((c) => waiting.includes(c) || c.State === "created");
}

/** Docker's container list carries health separately in the status string. */
function runtimeState(c: Docker.ContainerInfo, starts: Map<string, number>): string {
  const state = (c.State ?? "").toLowerCase();
  if (state === "exited" && /^Exited \([1-9]\d*\)/.test(c.Status)) return "failed";
  if (state !== "running") return state;
  if (/\(unhealthy\)/.test(c.Status)) return "unhealthy";
  if (/\(health: starting\)/.test(c.Status)) {
    const start = starts.get(c.Id);
    return start !== undefined && Date.now() - start >= HEALTH_CHECK_LIMIT_MS ? "unhealthy" : "checking";
  }
  return state;
}

export const isLiveContainerState = (state: string) => state === "running" || state === "checking" || state === "unhealthy";
const stackOwner = "com.docker.stack.namespace";
const composeOwner = "com.docker.compose.project";

/** A restart preserves the creation date. Only inspect warming containers
 * old enough to have exceeded the grace period, with a bounded fan-out.
 * If the latest start is unavailable, avoid declaring a timeout. */
async function healthCheckStarts(containers: Docker.ContainerInfo[]): Promise<Map<string, number>> {
  const starts = new Map<string, number>();
  const pending = containers.filter(c => c.State === "running" && /\(health: starting\)/.test(c.Status)
    && (c.Labels?.[composeOwner] || c.Labels?.[swarmOwner]) && c.Labels["com.docker.compose.oneoff"]?.toLowerCase() !== "true"
    && Date.now() - c.Created * 1000 >= HEALTH_CHECK_LIMIT_MS && /^[0-9a-f]{64}$/.test(c.Id)).slice(0, 16);
  if (!pending.length) return starts;
  const controller = new AbortController();
  await Promise.allSettled(pending.map(async ({ Id }) => {
    const detail = await withTimeout(docker.getContainer(Id).inspect({ abortSignal: controller.signal }),
      Math.min(2000, DOCKER_OP_TIMEOUT_MS), "checking container start time");
    const start = Date.parse(detail.State.StartedAt);
    if (detail.Id === Id && detail.State.Running && start > 0 && start <= Date.now()) starts.set(Id, start);
  }));
  controller.abort();
  return starts;
}

async function readRuntimeStates(): Promise<RuntimeStates> {
  const controller = new AbortController();
  const [containersResult, servicesResult] = await Promise.allSettled([
    withTimeout(docker.listContainers({ all: true, abortSignal: controller.signal }), DOCKER_OP_TIMEOUT_MS, "runtime sweep"),
    withTimeout(docker.listServices({ status: true, abortSignal: controller.signal }), DOCKER_OP_TIMEOUT_MS, "Swarm runtime sweep"),
  ]);
  controller.abort();
  if (containersResult.status === "rejected") throw containersResult.reason;
  const starts = await healthCheckStarts(containersResult.value);
  const compose = new Map<string, string[]>();
  const swarm = new Map<string, string[]>();
  const stack = new Map<string, string[]>();
  const members = new Map<string, Docker.ContainerInfo[]>();
  const services = servicesResult.status === "fulfilled"
    ? new Map(servicesResult.value.map((s) => [s.Spec?.Name, s])) : undefined;
  const push = (map: Map<string, string[]>, key: string, state: string) => {
    const list = map.get(key);
    if (list) list.push(state);
    else map.set(key, [state]);
  };
  for (const c of containersResult.value) {
    const labels = c.Labels ?? {};
    const project = labels[composeOwner];
    const namespace = labels[stackOwner];
    const name = labels[swarmOwner];
    if (labels["com.docker.compose.oneoff"]?.toLowerCase() === "true") continue;
    if (project && namespace === undefined && name === undefined) {
      push(compose, project, runtimeState(c, starts));
    }
    if (!name || !ownsContextContainer(labels, namespace ?? name)) continue;
    if (namespace ? !name.startsWith(namespace + "_") || name.length === namespace.length + 1 : project !== undefined) continue;
    const service = services?.get(name);
    if (services && (!service || namespace !== service.Spec?.Labels?.[stackOwner] ||
        (service.ID && service.ID !== labels["com.docker.swarm.service.id"]))) continue;
    const own = members.get(name) ?? [];
    own.push(c);
    members.set(name, own);
    if (namespace) push(stack, namespace, runtimeState(c, starts));
    else push(swarm, name, runtimeState(c, starts));
  }
  let swarmReplicas: RuntimeStates["swarmReplicas"];
  let stackReplicas: RuntimeStates["stackReplicas"];
  if (services) {
    swarmReplicas = new Map();
    stackReplicas = new Map();
    for (const [name, service] of services) {
      if (!name) continue;
      const summary = service.ServiceStatus;
      const valid = summary && Number.isSafeInteger(summary.RunningTasks) && summary.RunningTasks >= 0
        && Number.isSafeInteger(summary.DesiredTasks) && summary.DesiredTasks >= 0;
      const replicas: SwarmReplicas | undefined = valid ? { running: summary.RunningTasks, desired: summary.DesiredTasks } : undefined;
      const own = members.get(name) ?? [];
      if (replicas?.running === 0 && replicas.desired > 0 && waitsForHealthCheck(own, starts, service.UpdatedAt)) replicas.checking = true;
      swarmReplicas.set(name, replicas);
      const namespace = service.Spec?.Labels?.[stackOwner];
      if (!namespace) continue;
      const previous = stackReplicas.get(namespace);
      // One unavailable summary makes the aggregate unknown. Surplus tasks
      // during a rolling update cannot stand in for another missing member.
      if (!replicas || (stackReplicas.has(namespace) && !previous)) {
        stackReplicas.set(namespace, undefined);
        continue;
      }
      const local = own.filter((c) => c.State === "running").length;
      stackReplicas.set(namespace, {
        running: (previous?.running ?? 0) + replicas.running,
        desired: (previous?.desired ?? 0) + replicas.desired,
        verified: (previous?.verified ?? 0) + Math.min(local, replicas.running, replicas.desired),
        checking: previous ? previous.checking && replicas.checking : replicas.checking,
      });
    }
  }
  return { compose, swarm, stack, swarmReplicas, stackReplicas };
}

/**
 * Collapse a compose stack's container states into a health verdict.
 * "created" or "restarting" containers mean the stack is wedged mid-start
 * (the Docker-Desktop-VM-reset signature) — degraded, not running. A one-shot
 * helper exiting beside running siblings is normal and stays "running".
 */
export function deriveComposeRuntime(states: string[]): ServiceRuntime {
  const total = states.length;
  const running = states.filter(isLiveContainerState).length;
  const wedged = states.some((s) => ["created", "restarting", "dead", "paused", "failed", "unhealthy"].includes(s));
  if (total === 0 || running === 0) return { health: "not-running", running, total };
  if (wedged) return { health: "degraded", running, total };
  if (states.includes("checking")) return { health: "checking", running, total };
  return { health: "running", running, total };
}

/**
 * Swarm keeps exited task containers around after restarts/updates, so for
 * Swarm services only running tasks count. Never infer a live container from
 * a positive replica summary. It can lag or describe tasks on other workers.
 */
export function deriveSwarmRuntime(states: string[], replicas?: SwarmReplicas): ServiceRuntime {
  const live = states.filter(isLiveContainerState).length;
  const running = replicas?.desired === 0 ? 0 : Math.min(replicas?.verified ?? replicas?.running ?? live, live);
  let health: RuntimeHealth = "running";
  if (running === 0) health = replicas?.checking && live > 0 ? "checking" : "not-running";
  else if (states.includes("unhealthy") || (replicas && running < replicas.desired)) health = "degraded";
  else if (states.includes("checking")) health = "checking";
  if (replicas) return { health, running, total: replicas.desired, desired: replicas.desired };
  return { health, running, total: running || states.length };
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

function legacyOwner(container: Pick<Docker.ContainerInfo, "Names" | "Labels">, appName: string): boolean {
  if ([swarmOwner, "com.docker.stack.namespace", "com.docker.compose.project", "com.docker.compose.service"]
    .some(label => container.Labels?.[label] !== undefined)) return false;
  // A task ID is a single alphanumeric component. An additional suffix
  // indicates another container even if its name starts like a Swarm task.
  return (container.Names ?? []).some(name => {
    const bare = name.replace(/^\//, "");
    return bare === appName || (bare.startsWith(appName) && /^\.\d+\.[a-zA-Z0-9]+$/.test(bare.slice(appName.length)));
  });
}

/** Match exact ownership labels, falling back to legacy names only if unlabeled. */
export function matchServiceContainers(
  containers: Docker.ContainerInfo[],
  appName: string,
  requireLabel = false,
): Docker.ContainerInfo[] {
  if (!appName) return [];
  const owned = containers.filter((c) => ownsContextContainer(c.Labels, appName));
  if (requireLabel || owned.length > 0) return owned;
  return containers.filter((c) => legacyOwner(c, appName));
}

/**
 * Resolve a Dokploy appName to its running container id (most recent).
 *
 * When `allowed` is provided, the appName must be one of the caller's known
 * Dokploy-managed services — a defense-in-depth guard (the logs/metrics routes
 * also reject unknown apps up front) so an authed user can't tail arbitrary
 * host containers by name.
 */
export async function findContainerId(
  appName: string,
  allowed?: Set<string>,
): Promise<string | null> {
  if (!appName) return null;
  if (allowed && !allowed.has(appName)) return null;
  const containers = await withTimeout(
    docker.listContainers({ all: false }),
    DOCKER_OP_TIMEOUT_MS,
    `Listing containers for ${appName}`,
  );
  return matchServiceContainers(containers, appName)[0]?.Id ?? null;
}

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
    docker.listContainers({ all: false, filters: { label: [`${ownerLabel}=${appName}`] } }),
    DOCKER_OP_TIMEOUT_MS,
    "Listing service images",
  );
  const images: RunningServiceImage[] = [];
  for (const container of containers) {
    if (container.Labels?.[ownerLabel] !== appName || !ownsContextContainer(container.Labels, appName)) continue;
    const inspected = await withTimeout(
      docker.getContainer(container.Id).inspect(),
      DOCKER_OP_TIMEOUT_MS,
      "Inspecting service container",
    );
    if (!inspected.State.Running || inspected.Config.Labels?.[ownerLabel] !== appName ||
        !ownsContextContainer(inspected.Config.Labels, appName)) continue;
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

export interface LogLine {
  ts: number;
  text: string;
  stream?: LogStream;
}

type SecretConsumer = (secrets: string[]) => void;

/** Inspect the same immutable task ID before streaming or executing. Runtime
 * credentials may differ from the service's saved or pending variables. */
async function collectRuntimeSecrets(container: Docker.Container, id: string, appName: string, consume: SecretConsumer) {
  const info = await withTimeout(container.inspect(), DOCKER_OP_TIMEOUT_MS, "Checking runtime credentials");
  const labels = info.Config?.Labels;
  if (info.Id !== id || !Array.isArray(info.Config?.Env) ||
      (!ownsContextContainer(labels, appName) && !legacyOwner({ Names: [info.Name], Labels: labels }, appName))) {
    throw new Error("Cannot verify runtime credentials.");
  }
  const secrets = environmentLogSecrets(info.Config.Env);
  for (const entry of info.Config.Env) {
    const separator = entry.indexOf("=");
    if (separator > 0 && isSecretLogKey(entry.slice(0, separator))) secrets.push(entry.slice(separator + 1));
  }
  consume([...secretFragments(secrets)]);
}

/**
 * Follow a container's logs. Returns an async iterator of demuxed text lines
 * plus a `close()` to detach. Docker multiplexes stdout/stderr on one stream.
 */
export async function followLogs(
  appName: string,
  tail = 200,
  allowed?: Set<string>,
  onSecrets?: SecretConsumer,
): Promise<{ stream: NodeJS.ReadableStream; close: () => void } | null> {
  const id = await findContainerId(appName, allowed);
  if (!id) return null;
  const container = docker.getContainer(id);
  if (onSecrets) await collectRuntimeSecrets(container, id, appName, onSecrets);
  const raw = (await container.logs({
    follow: true,
    stdout: true,
    stderr: true,
    tail,
    timestamps: true,
  })) as unknown as Duplex;

  // Demux Docker's multiplexed stream into a single text stream.
  const { PassThrough } = await import("node:stream");
  const out = new PassThrough();
  container.modem.demuxStream(raw, out, out);
  raw.on("end", () => out.end());
  raw.on("close", () => out.end());
  raw.on("error", (e: Error) => out.destroy(e));

  return {
    stream: out,
    close: () => {
      try {
        (raw as Duplex).destroy();
      } catch {
        /* ignore */
      }
    },
  };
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

function belongsToService(container: Docker.ContainerInfo, appName: string): boolean {
  return ownsContextContainer(container.Labels, appName) || legacyOwner(container, appName);
}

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
        docker.listContainers({ all: false, abortSignal }),
      );
      const running = listed.filter((container) =>
        container.State === "running" && belongsToService(container, appName),
      );
      containers = running.length;
      if (!containers) return { status: "not-running", sample: null, containers: 0 };
      const samples = await Promise.all(running.map((container) =>
        statsRead(async (abortSignal) => {
          const options = { stream: false as const, abortSignal };
          const stats = await docker.getContainer(container.Id).stats(options);
          return toContainerSample(stats);
        }),
      ));
      return { status: "running", sample: sumContainerSamples(samples), containers };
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

  const cache = (s.memory_stats.stats as Record<string, number> | undefined)?.cache ?? 0;
  const memUsed = Math.max(0, (s.memory_stats.usage ?? 0) - cache);
  const memLimit = s.memory_stats.limit ?? 0;
  const memPct = memLimit > 0 ? (memUsed / memLimit) * 100 : 0;

  return { ts: Date.now(), cpu: Math.round(cpu * 100) / 100, memUsed, memLimit, memPct };
}

/** Stream resource samples for a container. */
export async function followStats(
  appName: string,
  allowed?: Set<string>
): Promise<{ stream: NodeJS.ReadableStream; close: () => void; toSample: typeof toSample } | null> {
  const id = await findContainerId(appName, allowed);
  if (!id) return null;
  const container = docker.getContainer(id);
  const raw = (await container.stats({ stream: true })) as unknown as NodeJS.ReadableStream;
  return {
    stream: raw,
    close: () => {
      try {
        (raw as Duplex).destroy();
      } catch {
        /* ignore */
      }
    },
    toSample,
  };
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
  opts: { timeoutMs?: number; maxBytes?: number; onSecrets?: SecretConsumer } = {}
): Promise<ExecResult | null> {
  const id = await findContainerId(appName);
  if (!id) return null;
  const { timeoutMs = 15_000, maxBytes = 1_000_000 } = opts;
  const container = docker.getContainer(id);
  if (opts.onSecrets) await collectRuntimeSecrets(container, id, appName, opts.onSecrets);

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

  const { PassThrough } = await import("node:stream");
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

/** Take one resource sample, or null if the container isn't running. */
export async function sampleStatsOnce(appName: string): Promise<Sample | null> {
  const id = await findContainerId(appName);
  if (!id) return null;
  const container = docker.getContainer(id);
  // stream:false returns one stats object with precpu_stats populated, so the
  // CPU delta in toSample() is meaningful. Bounded so a stalled daemon can't
  // hang a get_metrics tool call (or the background collector).
  const stats = (await withTimeout(
    container.stats({ stream: false }),
    DOCKER_OP_TIMEOUT_MS,
    `Sampling stats for ${appName}`,
  )) as unknown as Docker.ContainerStats;
  return toSample(stats);
}

/** Run this many copies of a service. */
export async function scaleService(appName: string, replicas: number): Promise<void> {
  if (!/^[a-zA-Z0-9][\w.-]{0,255}$/.test(appName)) throw new Error("Invalid Docker service name.");
  const service = docker.getService(appName);
  const { Version, Spec } = await withTimeout(service.inspect(), DOCKER_OP_TIMEOUT_MS, "Reading the service");
  if (Spec?.Name !== appName || !Spec.Mode?.Replicated || Spec.Mode.Replicated.Replicas === replicas) return;
  // Without _query and _body, dockerode also puts the app's variables into the address.
  await withTimeout(
    service.update({ _query: { version: Version.Index }, _body: { ...Spec, Mode: { Replicated: { Replicas: replicas } } } }),
    DOCKER_OP_TIMEOUT_MS, "Starting all copies",
  );
}

/** The image of a service once Docker has finished its update. If the new one didn't start, that's the old one again. */
export async function imageAfterUpdate(appName: string): Promise<string | undefined> {
  if (!/^[a-zA-Z0-9][\w.-]{0,255}$/.test(appName)) return undefined;
  const service = docker.getService(appName);
  let started = false;
  for (const from = Date.now(); ; await new Promise((resolve) => setTimeout(resolve, 1000))) {
    const { Spec, UpdateStatus } = await withTimeout(service.inspect(), DOCKER_OP_TIMEOUT_MS, "Reading the service");
    if (Spec?.Name !== appName) return undefined;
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

export interface ContainerHealth {
  /** A container matching the appName is running. */
  running: boolean;
  /** Docker state: running | restarting | exited | dead | created | paused | null. */
  state: string | null;
  /** Docker RestartCount, or null when no container exists. */
  restartCount: number | null;
}

/** Inspect the current task container for crash-loop signals. */
export async function containerHealth(appName: string): Promise<ContainerHealth> {
  const id = await findContainerId(appName);
  if (!id) return { running: false, state: null, restartCount: null };
  try {
    const info = await withTimeout(
      docker.getContainer(id).inspect(),
      DOCKER_OP_TIMEOUT_MS,
      `Inspecting ${appName}`,
    );
    return {
      running: info.State?.Running ?? false,
      state: info.State?.Status ?? null,
      restartCount: info.RestartCount ?? null,
    };
  } catch {
    return { running: false, state: null, restartCount: null };
  }
}

/** Inspect only the exact authorized local Swarm service; no mutation or env output. */
export async function readCurrentSwarmConfiguration(
  appName: string,
  allowed: Set<string>,
  signal?: AbortSignal,
): Promise<CurrentSwarmConfiguration | null> {
  if (!allowed.has(appName) || appName.length > 256 || !/^[a-zA-Z0-9][\w.-]*$/.test(appName)) return null;
  if (signal?.aborted) throw new Error("Configuration read cancelled.");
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

/** Read the last `tail` log lines (non-following), demuxed and timestamp-split. */
export async function readRecentLogs(
  appName: string, tail = 200, allowed?: Set<string>, onSecrets?: SecretConsumer,
): Promise<LogLine[]> {
  const id = await findContainerId(appName, allowed);
  if (!id) return [];
  const container = docker.getContainer(id);
  if (onSecrets) await collectRuntimeSecrets(container, id, appName, onSecrets);
  // follow:false returns the whole log slice as one Buffer, so we demux it
  // synchronously, retaining stdout/stderr, rather than through a stream. The
  // daemon call is bounded so a wedged container can't hang the caller.
  const buf = (await withTimeout(
    container.logs({
      follow: false,
      stdout: true,
      stderr: true,
      tail,
      timestamps: true,
    }),
    DOCKER_OP_TIMEOUT_MS,
    `Reading logs for ${appName}`,
  )) as unknown as Buffer;

  return parseDockerLogLines(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
}

/** Docker removes old containers at any time, also while their logs are read. */
function skipRemoved(error: { statusCode?: number }): null {
  if (error.statusCode !== 404 && error.statusCode !== 409) throw error;
  return null;
}

/** Read retained tasks from one deployment, including exited and failed tasks. */
export async function readDeploymentRuntimeLogs(
  appName: string,
  window: DeploymentRuntimeWindow,
  allowed: Set<string>,
  signal?: AbortSignal,
  audience: "deployment" | "context-graph" = "deployment",
): Promise<{ lines: LogLine[]; containers: number; truncated: boolean; secrets?: string[] }> {
  const empty = { lines: [], containers: 0, truncated: false };
  if (!appName || !allowed.has(appName) || !Number.isFinite(window.since)) return empty;
  if (signal?.aborted) throw new Error("Log read cancelled.");
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    return await withTimeout((async () => {
      const listed = await docker.listContainers({ all: audience === "deployment", abortSignal: controller.signal });
      const requireLabel = audience === "context-graph";
      const candidates = matchServiceContainers(listed, appName, requireLabel)
        // Docker's list rounds creation times to seconds; inspect below checks
        // exact timestamps so an older task in the same second cannot slip in.
        .filter((container) => container.Created * 1000 >= Math.floor(window.since / 1000) * 1000 &&
          (window.containersUntil === null || container.Created * 1000 < window.containersUntil))
        .sort((a, b) => b.Created - a.Created);
      // Oldest first, so that newer containers can use what older ones leave.
      const selected = candidates.slice(0, DEPLOYMENT_RUNTIME_CONTAINER_LIMIT).reverse();
      let bytesLeft = audience === "context-graph" ? 128 * 1024 : DEPLOYMENT_RUNTIME_BYTE_LIMIT;
      const allLines: LogLine[] = [];
      const secrets = new Set<string>();
      let containers = 0;
      let truncated = candidates.length > selected.length;

      // A small sequential batch bounds socket work and shares one overall
      // deadline. No collector history or current-container fallback is used.
      for (const [index, candidate] of selected.entries()) {
        if (controller.signal.aborted) throw new Error("Log read cancelled.");
        const info = await docker.getContainer(candidate.Id).inspect({ abortSignal: controller.signal }).catch(skipRemoved);
        if (!info || !containerInDeploymentWindow(info.Created, window)) continue;
        const inspected = { ...candidate, Labels: info.Config?.Labels ?? {}, Names: [info.Name] };
        if (!matchServiceContainers([inspected], appName, requireLabel).length) continue;
        // A historical deployment can have different variables from today's
        // service, and shared references are resolved only in the task env.
        // These values stay server-side and are used solely for redaction.
        for (const value of environmentLogSecrets(info.Config?.Env ?? [])) secrets.add(value);
        // An agent context never receives even ordinary resolved values (e.g.
        // short PINs or variables supplied by Compose outside the service env).
        if (audience === "context-graph") {
          for (const entry of info.Config?.Env ?? []) {
            const separator = entry.indexOf("=");
            if (separator < 1) continue;
            const value = entry.slice(separator + 1);
            if (value) secrets.add(value);
          }
        }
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
          return readBoundedLogStream(raw, byteLimit, controller.signal, requireLabel);
        };
        // Docker needs seconds to send thousands of long lines, and the newest ones can be enough.
        let slice = await read(DEPLOYMENT_RUNTIME_LINE_LIMIT / 10).catch(skipRemoved);
        if (audience === "deployment" && slice && !slice.full) slice = await read(DEPLOYMENT_RUNTIME_LINE_LIMIT).catch(skipRemoved);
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
  context = false,
): Promise<{ bytes: Buffer; truncated: boolean; full: boolean }> {
  return new Promise((resolve, reject) => {
    const lines: Buffer[] = [];
    // A long line comes in pieces, and those of stdout and stderr can be mixed.
    const unfinished = [0, 1, 2].map(() => ({ pieces: [] as Buffer[], length: 0 }));
    let unread: Buffer = Buffer.alloc(0);
    let received = 0;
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
        if (context) {
          // Do not send a partial credential to the graph when a frame or a
          // final write is missing its terminator.
          truncated ||= unread.length > 0 || unfinished.some((line) => line.length > 0);
        } else unfinished.forEach(endLine);
        resolve({ bytes: Buffer.concat(lines), truncated: truncated || dropped > 0, full: dropped > 1 });
      }
      stream.destroy();
    };
    const abort = () => finish(new Error("Log read cancelled."));
    signal.addEventListener("abort", abort, { once: true });
    stream.on("data", (chunk: Buffer) => {
      if (done) return;
      received += chunk.length;
      // Bound input work as well as retained bytes for the context collector.
      if (context && received > 4 * 1024 * 1024) return finish(new Error("Log input too large."));
      unread = Buffer.concat([unread, chunk]);
      tty ??= unread[0] > 3; // Without frames, a log starts with the first digit of a time.
      while (unread.length >= (tty ? 1 : 8)) {
        const end = tty ? unread.indexOf(10) + 1 || unread.length : 8 + unread.readUInt32BE(4);
        if (context && !tty && end > 128 * 1024) return finish(new Error("Log frame too large."));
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
    docker.listContainers({ all: false }),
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

  const { PassThrough } = await import("node:stream");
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
