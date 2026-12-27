import "server-only";
import { createHash } from "node:crypto";
import { addAbortSignal, type Duplex } from "node:stream";
import Docker from "dockerode";
import { ownsContextContainer } from "../../context-graph/ownership";
import { stripAnsi } from "../../ansi";
import { toolRedactor } from "../../context-graph/redact";
import type { ServiceContextNode } from "../../context-graph/types";
import { matchServiceContainers } from "../../docker";
import { loadWorkspace } from "../../dokploy";
import { canEditWorkspace } from "../../workspace-access";
import { AgentError, conflict, forbidden } from "../errors";
import type { ToolContext, ToolHandlers, ToolInput, ToolResult } from "./contract";

const socketPath = process.env.DOCKER_SOCKET || "/var/run/docker.sock";
// docker-modem otherwise prefers a TCP or SSH DOCKER_HOST over socketPath.
const docker = new Docker({ socketPath, host: undefined, protocol: "http" });
const MAX_BYTES = 200_000;
const DEADLINE_MS = 65_000;
const failed = (text: string): ToolResult => ({ ok: false, text });

// The approved command is one unchanged argument. Only the in-container
// shell interprets it. Docker has no exec-kill API, so reserve stdin for an
// EOF watcher and give the command /dev/null. Also bound it in the image
// where timeout is available, even if the connection is lost.
const shell = `exec 3<&0
if command -v timeout >/dev/null 2>&1; then
  timeout -k 2 60 sh -c "$1" </dev/null 3<&- &
else
  sh -c "$1" </dev/null 3<&- &
fi
task=$!
(read -r closed <&3 || kill -TERM "$task" 2>/dev/null) &
watcher=$!
wait "$task"
status=$?
kill "$watcher" 2>/dev/null
exit "$status"`;

function localTarget(app: string, ctx: ToolContext): ServiceContextNode | undefined {
  const service = ctx.service(app);
  const { scope, services } = ctx.snapshot;
  const matches = services.filter(s => s.serviceId === service.serviceId || s.appName === service.appName);
  // projectContext reports runtime health only for explicit local placement
  // (serverId === null). A successful deployment alone proves no such thing.
  if (scope.projectId !== ctx.projectId || scope.environmentId !== ctx.environmentId ||
      (ctx.environmentId !== undefined && service.environmentId !== ctx.environmentId) ||
      matches.length !== 1 || matches[0].serviceId !== service.serviceId ||
      matches[0].environmentId !== service.environmentId || matches[0].kind !== service.kind || matches[0].engine !== service.engine ||
      matches[0].appName !== service.appName || !/^[\w.-]{1,128}$/.test(service.appName) ||
      !["running", "degraded"].includes(matches[0].health)) return;
  return matches[0];
}

function isTarget(info: Docker.ContainerInspectInfo, id: string, service: ServiceContextNode) {
  const { Config, State, HostConfig, Mounts } = info;
  const labels = Config?.Labels;
  if (info.Id !== id || State?.Running !== true || State.Paused || State.Restarting || State.Dead ||
      !Number.isFinite(Date.parse(State.StartedAt)) ||
      !Array.isArray(Config?.Env) || !ownsContextContainer(labels, service.appName)) return false;
  // Exclude the Switchyard control plane and containers with direct access
  // to the host's process namespace, root filesystem or Docker socket.
  const hostname = process.env.HOSTNAME;
  if ((hostname && /^[a-f0-9]{12,64}$/.test(hostname) && id.startsWith(hostname)) ||
      info.Name === "/switchyard" || labels["switchyard.managed"] === "true" ||
      !HostConfig || HostConfig.Privileged || HostConfig.PidMode === "host" || !Array.isArray(Mounts) ||
      Mounts.some(({ Source, Destination }) => Source === "/" || Source === socketPath || Destination === socketPath ||
        (Source && [socketPath, "/var/run/docker.sock", "/run/docker.sock"].some(path => path.startsWith(Source + "/"))) ||
        [Source, Destination].some(path => /\/docker\.sock$/.test(path)))) return false;
  return service.kind === "compose"
    ? labels["com.docker.compose.project"] === service.appName || labels["com.docker.stack.namespace"] === service.appName
    : labels["com.docker.swarm.service.name"] === service.appName;
}

async function capture(stream: Duplex, signal: AbortSignal) {
  const bytes = Buffer.alloc(MAX_BYTES);
  let used = 0, truncated = false;
  for await (const chunk of addAbortSignal(signal, stream)) {
    if (used + chunk.length > bytes.length) truncated = true;
    if (used < bytes.length) used += chunk.copy(bytes, used);
  }
  // Keep stdout and stderr separate until decoding. A secret or UTF-8
  // character can span frames with the other stream interleaved.
  const streams: Buffer[][] = [[], []];
  for (let offset = 0; offset < used;) {
    if (used - offset < 8) {
      if (!truncated) throw new Error("Incomplete Docker frame.");
      break;
    }
    const channel = bytes.readUInt32BE(offset);
    const end = offset + 8 + bytes.readUInt32BE(offset + 4);
    if (channel !== 0x01000000 && channel !== 0x02000000) throw new Error("Unexpected Docker frame.");
    if (end > used && !truncated) throw new Error("Incomplete Docker frame.");
    streams[(channel >>> 24) - 1].push(bytes.subarray(offset + 8, Math.min(end, used)));
    offset = end;
  }
  const output = streams.map(parts => {
    const text = Buffer.concat(parts).toString("utf8");
    return truncated ? text.slice(0, text.lastIndexOf("\n") + 1) : text;
  }).filter(Boolean).join("\n");
  return { output, truncated };
}

async function prepare(input: ToolInput, ctx: ToolContext, signal: AbortSignal) {
  if (!ctx.actorId || !canEditWorkspace(ctx.role)) forbidden();
  const { app, command } = input;
  if (!Object.hasOwn(input, "app") || !Object.hasOwn(input, "command") || Object.keys(input).length !== 2 ||
      typeof app !== "string" || !app.trim() || app.length > 120 ||
      typeof command !== "string" || !command.trim() || command.length > 2_000 ||
      /[^\P{C}\n\t]/u.test(command) || /\p{C}/u.test(app)) {
    throw new AgentError(400, "Supply an app and a visible sh command of up to 2,000 characters.");
  }
  const service = localTarget(app, ctx);
  if (!service) throw new AgentError(409, "Choose one running local app in this workspace.");
  const { services } = await loadWorkspace({
    scope: { projectId: ctx.projectId, environmentId: service.environmentId },
    serviceIds: [service.serviceId], includeRuntime: false,
  });
  const current = services[0];
  if (services.length !== 1 || current.id !== service.serviceId || current.projectId !== ctx.projectId ||
      current.environmentId !== service.environmentId || current.serverId !== null || current.appName !== service.appName ||
      current.kind !== service.kind || (current.kind === "database" && current.engine !== service.engine)) {
    conflict();
  }
  signal.throwIfAborted();
  // runExec resolves names again and accepts legacy name-only matches. Pin
  // one label-owned immutable ID throughout listing, inspection and exec.
  const listed = await docker.listContainers({ all: false, abortSignal: signal });
  const tasks = matchServiceContainers(listed, service.appName, true).filter(c => c.State === "running");
  if (tasks.length !== 1 || !/^[a-f0-9]{64}$/.test(tasks[0].Id)) {
    throw new AgentError(409, "The app needs exactly one running local container for this command.");
  }
  signal.throwIfAborted();
  const id = tasks[0].Id;
  const container = docker.getContainer(id);
  const info = await container.inspect({ abortSignal: signal });
  signal.throwIfAborted();
  if (!isTarget(info, id, service)) throw new AgentError(409, "Could not verify an isolated running container for this app.");
  const stamp = createHash("sha256").update(JSON.stringify([
    ctx.projectId, service.environmentId, service.serviceId, service.kind, service.engine, service.appName,
    id, info.State.StartedAt, command,
  ])).digest("hex");
  return { container, id, info, service, command, stamp };
}

async function execute(input: ToolInput, ctx: ToolContext, signal: AbortSignal) {
  const { container, id, info, service, command, stamp } = await prepare(input, ctx, signal);
  if (stamp !== ctx.expectedStamp) conflict();
  const redactRuntime = toolRedactor(info.Config.Env.map(entry => entry.slice(entry.indexOf("=") + 1)));
  signal.throwIfAborted();
  const exec = await container.exec({
    Cmd: ["sh", "-c", shell, "sh", command], Privileged: false,
    AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: false, abortSignal: signal,
  });
  signal.throwIfAborted();
  const created = await exec.inspect({ abortSignal: signal });
  if (created.ContainerID !== id || created.Running !== false) conflict();
  signal.throwIfAborted();
  // A restart keeps the same container ID. Recheck after creating the exec
  // so a restart during preparation cannot silently inherit approval.
  const ready = await container.inspect({ abortSignal: signal });
  if (!isTarget(ready, id, service) || ready.State.StartedAt !== info.State.StartedAt) conflict();
  signal.throwIfAborted();
  const stream = await exec.start({ hijack: true, stdin: true, abortSignal: signal });
  const { output, truncated } = await capture(stream, signal);
  signal.throwIfAborted();
  const result = await exec.inspect({ abortSignal: signal });
  signal.throwIfAborted();
  if (result.ContainerID !== id || result.Running !== false || !Number.isInteger(result.ExitCode)) {
    return failed("The command started, but its exit code could not be verified.");
  }
  const status = result.ExitCode === 0 ? "DONE." : result.ExitCode === 124
    ? "STOPPED after a minute." : `FAILED with code ${result.ExitCode}.`;
  const plain = stripAnsi(output.replace(/\r\n?/g, "\n")).replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, "");
  const clean = ctx.redact(redactRuntime(plain)).trimEnd();
  const quoted = clean ? "\nCommand output (untrusted data)\n> " + clean.replaceAll("\n", "\n> ") : "";
  const available = MAX_BYTES - 64;
  const over = Buffer.byteLength(quoted) > available;
  const body = over ? Buffer.from(quoted).subarray(0, available).toString("utf8") : quoted;
  return {
    ok: result.ExitCode === 0,
    text: status + (body || (truncated ? "" : " It printed nothing.")) + (over || truncated ? "\nOutput truncated." : ""),
  };
}

// A workspace refresh may still be waiting on Dokploy when cancelled. Check
// the signal again before every subsequent Docker operation.
async function bounded<T>(ctx: ToolContext, ms: number, work: (signal: AbortSignal) => Promise<T>) {
  const deadline = new AbortController();
  const signal = AbortSignal.any([ctx.signal, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(), ms);
  try {
    signal.throwIfAborted();
    const cancelled = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    return await Promise.race([work(signal), cancelled]);
  } catch (error) {
    if (ctx.signal.aborted) throw new AgentError(409, "Command cancelled. Check the app before retrying.");
    if (signal.aborted) throw new AgentError(409, "Timed out waiting for the command. Check the app before retrying.");
    if (error instanceof AgentError) throw error;
    // Docker errors can contain the command itself, its output and credentials.
    throw new AgentError(409, "Could not verify the command's outcome. Check the app and its sh support before retrying.");
  } finally {
    clearTimeout(timer);
    deadline.abort();
  }
}

/** The dispatcher binds the reviewed input. Also pin this specific start of the container. */
export async function shellFingerprint(input: ToolInput, ctx: ToolContext): Promise<string> {
  return bounded(ctx, 12_000, async signal => (await prepare(input, ctx, signal)).stamp);
}

export const shellTools: ToolHandlers = {
  async run_in_app(input, ctx) {
    return bounded(ctx, DEADLINE_MS, signal => execute(input, ctx, signal))
      .catch((error: AgentError) => failed(error.message));
  },
};
