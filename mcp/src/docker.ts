/**
 * Self-contained Docker access for bounded log tails and a single metrics
 * sample — the data plane, mirroring dashboard/src/lib/docker.ts.
 *
 * Unlike the dashboard (which streams over SSE), an MCP tool call is one-shot,
 * so these read a bounded snapshot and return. A Dokploy service's `appName` is
 * the prefix of its Swarm task container name.
 *
 * Socket path defaults to /var/run/docker.sock; on Windows Docker Desktop set
 * DOCKER_SOCKET=//./pipe/docker_engine.
 */
import { get, type IncomingMessage } from "node:http";
import { stripVTControlCharacters } from "node:util";
import Docker, { type ContainerStats } from "dockerode";
import { createTextRedactor } from "./blueprint/error-redaction.js";
import { environmentLogSecrets, entryLogSecrets } from "./blueprint/log-secret-policy.js";
import { variableValues } from "./blueprint/shared-variables.js";
import { ToolError } from "./errors.js";

const socketPath = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
function localEndpoint(): boolean {
  if (process.env.SWITCHYARD_MCP_DISABLE_DOCKER === "1") return false;
  try {
    const url = new URL(process.env.DOKPLOY_URL ?? "http://localhost:3000");
    return url.protocol === "http:" && ["localhost", "localhost.", "127.0.0.1", "[::1]"].includes(url.hostname)
      && url.pathname === "/" && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}
const engine = localEndpoint() ? new Docker({ socketPath, timeout: 15_000 }) : null;

// A service on a remote Dokploy endpoint can share a name with a local one.
function localDocker(): Docker {
  if (!engine) throw new ToolError("Local Docker access is disabled for this MCP server.");
  return engine;
}

/** Resolve a Dokploy appName to its running container id (most recent). */
async function findContainerId(appName: string): Promise<string | null> {
  if (!appName) return null;
  const containers = await localDocker().listContainers({ all: false });
  const owners = ["com.docker.swarm.service.name", "com.docker.stack.namespace", "com.docker.compose.project"];
  const owned = containers.find((c) => owners.some((key) => c.Labels?.[key] === appName));
  if (owned) return owned.Id;
  // Legacy containers without ownership labels must match a whole task or name.
  const legacy = containers.find((c) => !c.Labels?.["com.docker.compose.service"] &&
    owners.every((key) => c.Labels?.[key] === undefined) && c.Names.some((name) => {
      const bare = name.replace(/^\//, "");
      return bare === appName || (bare.startsWith(appName) && /^\.\d+\.[\w-]+$/.test(bare.slice(appName.length)));
    }));
  return legacy?.Id ?? null;
}

/**
 * Demux Docker's multiplexed log buffer into plain text. Non-TTY containers
 * frame each chunk with an 8-byte header ([stream, 0,0,0, size(4 BE)]); TTY
 * containers emit raw bytes. We detect the framing and fall back to raw.
 */
function demux(buf: Buffer): string {
  const chunks: Buffer[] = [];
  let i = 0;
  while (i + 8 <= buf.length) {
    const type = buf[i]!;
    if (type > 2 || buf[i + 1] !== 0 || buf[i + 2] !== 0 || buf[i + 3] !== 0) {
      // Not a frame header — treat the whole buffer as raw (TTY) output.
      return buf.toString("utf8");
    }
    const size = buf.readUInt32BE(i + 4);
    const start = i + 8;
    const end = start + size;
    if (end > buf.length) break;
    chunks.push(buf.subarray(start, end));
    i = end;
  }
  return chunks.length ? Buffer.concat(chunks).toString("utf8") : buf.toString("utf8");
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

// Dockerode buffers the full response for follow=false. Count bytes on the
// local socket first, because a single log line can exceed the tail limit.
async function logTail(id: string, tail: number): Promise<Buffer> {
  const path = `/containers/${encodeURIComponent(id)}/logs?stdout=1&stderr=1&timestamps=1&tail=${tail}`;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get({ socketPath, path, signal: AbortSignal.timeout(15_000) }, resolve).on("error", reject);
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
export async function readLogs(appName: string, tail = 200, env?: string | null): Promise<LogsResult> {
  const id = await findContainerId(appName);
  if (!id) return { running: false, lines: [] };
  const { Config } = await localDocker().getContainer(id).inspect();
  if (!Array.isArray(Config?.Env)) throw new ToolError("Cannot verify the service's runtime environment.");
  const stored = Object.entries(variableValues(env ?? ""));
  const secrets = [
    ...entryLogSecrets(stored), ...environmentLogSecrets(Config.Env),
    // Blueprint secrets can be assigned to arbitrary variable names.
    ...stored.map(([, value]) => value).filter((value) => value.length >= 6),
    process.env.DOKPLOY_PASSWORD, process.env.DOKPLOY_API_KEY, process.env.SWITCHYARD_BLUEPRINT_LLM_API_KEY,
  ];
  const redact = createTextRedactor(secrets, "[redacted]");
  const text = stripVTControlCharacters(demux(await logTail(id, tail)))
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

function toSample(s: ContainerStats): Omit<MetricsSample, "running"> {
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
  const id = await findContainerId(appName);
  if (!id) {
    return { running: false, cpuPercent: 0, memUsedBytes: 0, memLimitBytes: 0, memPercent: 0 };
  }
  const container = localDocker().getContainer(id);
  const stats = (await container.stats({ stream: false })) as unknown as ContainerStats;
  return { running: true, ...toSample(stats) };
}
