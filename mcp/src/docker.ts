/**
 * Self-contained Docker access for bounded log tails and a single metrics
 * sample — the data plane, mirroring dashboard/src/lib/docker.ts.
 *
 * Unlike the dashboard (which streams over SSE), an MCP tool call is one-shot,
 * so these read a bounded snapshot and return. Runtime and operations reuse
 * the same local-only Docker transport.
 *
 * Socket path defaults to /var/run/docker.sock; on Windows Docker Desktop set
 * DOCKER_SOCKET=//./pipe/docker_engine.
 */
import { get, type IncomingMessage } from "node:http";
import { addAbortSignal, Readable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import Docker, { type ContainerStats } from "dockerode";
import { createTextRedactor } from "./blueprint/error-redaction.js";
import { entryLogSecrets, isSecretLogKey } from "./blueprint/log-secret-policy.js";
import { variableValues } from "./blueprint/shared-variables.js";
import { ToolError } from "./errors.js";
import { secretFragments } from "../dist/context/context-graph/secret-fragments.js";
import { MAX_LOG_LINES, serverSecrets } from "../dist/context/context-graph/redact.js";
import { ownsContextContainer } from "../dist/context/context-graph/ownership.js";

const dockerHost = process.env.DOCKER_HOST ?? "";
const configuredSocket = process.env.DOCKER_SOCKET;
const socketPath = configuredSocket ?? (dockerHost.startsWith("unix://") ? dockerHost.slice(7)
  : dockerHost.startsWith("npipe://") ? dockerHost.slice(8) : "/var/run/docker.sock");
const localPipe = (path: string) => /^\/\/\.\/pipe\/[a-z0-9_-][a-z0-9_.-]*$/i.test(path.replaceAll("\\", "/"));
const localSocket = (path: string) => /^\/(?!\/)[^\\?#\x00-\x1f]+$/.test(path) && !path.split("/").includes("..");

function localEndpoint(): boolean {
  if (process.env.SWITCHYARD_MCP_DISABLE_DOCKER === "1") return false;
  // docker-modem gives a TCP DOCKER_HOST priority over an explicit socket.
  // Only the loopback bridge used by Windows/WSL and local sockets are supported.
  if ((process.env.DOCKER_HOST ?? "") !== dockerHost || process.env.DOCKER_SOCKET !== configuredSocket ||
      !localSocket(socketPath) && !localPipe(socketPath)) return false;
  if (dockerHost && dockerHost !== "tcp://127.0.0.1:2375" &&
      !(dockerHost.startsWith("unix://") && localSocket(dockerHost.slice(7))) &&
      !(dockerHost.startsWith("npipe://") && localPipe(dockerHost.slice(8)))) return false;
  if (dockerHost.startsWith("tcp:") && (process.env.DOCKER_PATH_PREFIX && process.env.DOCKER_PATH_PREFIX !== "/" ||
      process.env.DOCKER_TLS_VERIFY === "1" || process.env.DOCKER_CERT_PATH)) return false;
  // Test the raw URL before parsing can collapse a proxy path or unusual IP literal.
  const endpoint = process.env.DOKPLOY_URL ?? "http://localhost:3000";
  const match = /^http:\/\/(?:localhost\.?|127\.0\.0\.1|\[::1\])(?::([1-9]\d{0,4}))?\/?$/i.exec(endpoint);
  return !!match && (!match[1] || Number(match[1]) <= 65535);
}
const engine = localEndpoint() ? new Docker({ socketPath, timeout: 15_000 }) : null;

// A service on a remote Dokploy endpoint can share a name with a local one.
export function localDocker(): Docker {
  if (!engine || !localEndpoint()) throw new ToolError("Local Docker access is disabled for this MCP server.");
  return engine;
}

function legacyOwner(labels: Record<string, string> | undefined, names: string[], appName: string) {
  const owners = ["com.docker.swarm.service.name", "com.docker.stack.namespace",
    "com.docker.compose.project", "com.docker.compose.service"];
  return owners.every((key) => labels?.[key] === undefined) && names.some((name) => {
    const bare = name.replace(/^\//, "");
    return bare === appName || (bare.startsWith(appName) && /^\.\d+\.[\w-]+$/.test(bare.slice(appName.length)));
  });
}

/** A conflicting owner label always disqualifies the container. Prefer
 * labeled tasks over legacy containers matching a whole task or name. */
async function findContainer(appName: string) {
  if (!appName) return null;
  const containers = await localDocker().listContainers({ all: false });
  const owned = containers.find((c) => ownsContextContainer(c.Labels, appName));
  if (owned) return { id: owned.Id, legacy: false };
  const legacy = containers.find((c) => legacyOwner(c.Labels, c.Names, appName));
  return legacy ? { id: legacy.Id, legacy: true } : null;
}

/** Run this many copies of a service. */
export async function scaleService(appName: string, replicas: number): Promise<void> {
  if (!/^[a-z0-9][\w.-]{0,254}$/i.test(appName)) throw new ToolError("Invalid Docker service name.");
  const service = localDocker().getService(appName);
  const { Version, Spec } = await service.inspect();
  if (Spec?.Name !== appName || !Spec.Mode?.Replicated || Spec.Mode.Replicated.Replicas === replicas) return;
  // Without _query and _body, dockerode also puts the app's variables into the address.
  await service.update({ _query: { version: Version.Index }, _body: { ...Spec, Mode: { Replicated: { Replicas: replicas } } } });
}

export interface LogsResult {
  running: boolean;
  lines: string[];
}

/** A partial frame or a stream switch mid-line can defeat literal masking.
 * Keep complete records only and never reinterpret broken frames as TTY. */
function completeLogText(bytes: Buffer, tty: boolean): string {
  if (!bytes.length) return "";
  const parts: Buffer[] = [];
  if (tty) parts.push(bytes);
  else {
    let previous: number | undefined;
    for (let i = 0; i < bytes.length;) {
      const type = bytes[i];
      if (i + 8 > bytes.length || (type !== 1 && type !== 2) || bytes.readUIntBE(i + 1, 3) !== 0) return "";
      if (previous !== undefined && type !== previous && bytes[i - 1] !== 10) return "";
      const size = bytes.readUInt32BE(i + 4);
      i += 8;
      if (size === 0 || size > bytes.length - i) return "";
      parts.push(bytes.subarray(i, i + size));
      i += size;
      previous = type;
    }
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts));
  return text.endsWith("\n") ? text : "";
}

/** Graph evidence requires an exact owner label. Never use a prefix match or
 * buffer an arbitrary Docker response, even for a small requested line count. */
export async function readContextLogs(appName: string) {
  const docker = localDocker();
  const abortSignal = AbortSignal.timeout(5_000);
  const containers = await docker.listContainers({ all: false, abortSignal });
  const id = containers.find((c) => ownsContextContainer(c.Labels, appName))?.Id;
  if (!id) return { lines: [] };
  const info = await docker.getContainer(id).inspect({ abortSignal });
  if (!ownsContextContainer(info.Config?.Labels, appName) || !Array.isArray(info.Config.Env)) return { lines: [] };
  const stream = await new Promise<Readable>((resolve, reject) => {
    docker.modem.dial({
      path: `/containers/${encodeURIComponent(id)}/logs?`,
      method: "GET", isStream: true, abortSignal,
      options: { follow: false, stdout: true, stderr: true, tail: MAX_LOG_LINES + 1 },
      statusCodes: { 200: true, 404: "container unavailable", 500: "log read failed" },
    }, (error, data) => {
      if (error || !(data instanceof Readable)) reject(new Error("Container logs unavailable."));
      else resolve(data);
    });
  });
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of addAbortSignal(abortSignal, stream)) {
    if (!Buffer.isBuffer(chunk) || (size += chunk.length) > 128 * 1024) return { lines: [] };
    chunks.push(chunk);
  }
  const lines = completeLogText(Buffer.concat(chunks), info.Config.Tty === true).split(/\r?\n/).filter(Boolean);
  const secrets = info.Config.Env.map((entry) => entry.slice(entry.indexOf("=") + 1));
  return { lines, secrets };
}

// Dockerode buffers the full response for follow=false. Count bytes on the
// local socket first, because a single log line can exceed the tail limit.
async function logTail(id: string, tail: number): Promise<Buffer> {
  const path = `/containers/${encodeURIComponent(id)}/logs?stdout=1&stderr=1&timestamps=1&tail=${tail}`;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const endpoint = dockerHost.startsWith("tcp:") ? { host: "127.0.0.1", port: 2375 } : { socketPath };
    get({ ...endpoint, path, signal: AbortSignal.timeout(15_000) }, resolve).on("error", reject);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw new ToolError("Cannot read Docker logs.");
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw new ToolError("Log tail exceeds 1 MiB. Request fewer lines.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Redact both the stored variables and the running container's resolved values. */
export async function readLogs(
  appName: string, tail = 200, env?: string | null, additionalSecrets: Iterable<string> = [],
): Promise<LogsResult> {
  const match = await findContainer(appName);
  if (!match) return { running: false, lines: [] };
  const { Config, Name } = await localDocker().getContainer(match.id).inspect();
  if (!ownsContextContainer(Config?.Labels, appName) && !(match.legacy && legacyOwner(Config?.Labels, [Name], appName))) {
    throw new ToolError("Cannot verify Docker ownership.");
  }
  if (!Array.isArray(Config?.Env)) throw new ToolError("Cannot verify the service's runtime environment.");
  const entries = Object.entries(variableValues(env ?? ""));
  for (const assignment of Config.Env) {
    const separator = assignment.indexOf("=");
    if (separator > 0) entries.push([assignment.slice(0, separator), assignment.slice(separator + 1)]);
  }
  const secrets = secretFragments([
    ...additionalSecrets, ...serverSecrets(), ...entryLogSecrets(entries),
    // A blueprint can give a secret any name; explicitly named credentials
    // can also be short, numeric or otherwise look like ordinary settings.
    ...entries.filter(([key, value]) => value.length >= 6 || isSecretLogKey(key)).map(([, value]) => value),
  ]);
  const redact = createTextRedactor([...secrets], "[redacted]");
  const bytes = await logTail(match.id, tail);
  const text = stripVTControlCharacters(completeLogText(bytes, Config.Tty === true))
    .replace(/# switchyard:reference-source[^\r\n]*/g, "[redacted]")
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/g, "[redacted]");
  const lines = redact(text).split(/\r?\n/).filter(Boolean).slice(-tail);
  return { running: true, lines };
}

export interface MetricsSample {
  running: boolean;
  cpuPercent: number;
  memUsedBytes: number;
  memLimitBytes: number;
  memPercent: number;
}

export function toSample(s: ContainerStats): Omit<MetricsSample, "running"> {
  const cpuDelta = s.cpu_stats.cpu_usage.total_usage - s.precpu_stats.cpu_usage.total_usage;
  const sysDelta = (s.cpu_stats.system_cpu_usage ?? 0) - (s.precpu_stats.system_cpu_usage ?? 0);
  const cpus = s.cpu_stats.online_cpus || s.cpu_stats.cpu_usage.percpu_usage?.length || 1;
  const cpu = sysDelta > 0 && cpuDelta > 0 ? (cpuDelta / sysDelta) * cpus * 100 : 0;

  const cache = (s.memory_stats.stats as Record<string, number> | undefined)?.cache ?? 0;
  const memUsed = Math.max(0, (s.memory_stats.usage ?? 0) - cache);
  const memLimit = s.memory_stats.limit ?? 0;
  const memPct = memLimit > 0 ? (memUsed / memLimit) * 100 : 0;

  return {
    cpuPercent: Math.round(cpu * 100) / 100,
    memUsedBytes: memUsed,
    memLimitBytes: memLimit,
    memPercent: Math.round(memPct * 100) / 100,
  };
}

/** Take a single (non-streaming) CPU/memory sample for a container. */
export async function readMetrics(appName: string): Promise<MetricsSample> {
  const match = await findContainer(appName);
  if (!match) {
    return { running: false, cpuPercent: 0, memUsedBytes: 0, memLimitBytes: 0, memPercent: 0 };
  }
  const container = localDocker().getContainer(match.id);
  const stats = (await container.stats({ stream: false })) as unknown as ContainerStats;
  return { running: true, ...toSample(stats) };
}
