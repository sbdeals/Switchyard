/** Is an app running, or does it start and stop again and again? And what did it say last? */
import "server-only";
import Docker from "dockerode";
import { beginningOf } from "./cut";
import type { ServiceKind } from "./dokploy";
import { listContainers } from "./labels";
import { parseDockerLogLines, type ExportLogLine } from "./log-export";

const docker = new Docker({ socketPath: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock" });
const LIMIT_MS = 10_000;
/** Whatever ran for that long has worked. */
export const WORKED_MS = 30_000;

function within<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Docker didn't answer in time.")), LIMIT_MS);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

export interface RunState {
  running: number;
  /** How many copies there should be. */
  wanted: number;
  /** Copies of the version before that were told to stop and still answer. */
  leaving: number;
  /** Copies that ended by themselves since the given time, without those of a version that somebody has replaced. */
  stopped: number;
  /** When the last of them ended. */
  lastStop: number | null;
  /** When the newest of those that run now started. */
  upSince: number | null;
  /** Why the chosen one ended, in plain words: "It stops with an error (code 1)". Null when nothing stopped. */
  reason: string | null;
  /** The container of the chosen one, for its last words. */
  container: string | null;
  /** The container of the newest one that runs. */
  up: string | null;
  /** What runs isn't what stopped, but the version from before: Docker has put that one back. */
  wentBack: boolean;
  /** The chosen one is a helper that failed right away, and that nobody asked Docker to start again. */
  once?: boolean;
}

/**
 * Which of the stopped copies explains it. After a deployment it is the first:
 * when a new version fails, Docker starts the old one again, and if that fails
 * too, its words would hide the real reason.
 */
type Which = "first" | "last";

interface SwarmTask {
  CreatedAt?: string;
  DesiredState?: string;
  /** Only a stack has more than one. */
  ServiceID?: string;
  /** The same for every copy of one version. Dokploy counts in ForceUpdate how often it has put one online. */
  Spec?: { ForceUpdate?: number; RestartPolicy?: { Condition?: string } };
  Status?: { State?: string; Err?: string; Timestamp?: string; ContainerStatus?: { ContainerID?: string; ExitCode?: number } };
}

const CALLED_OFF = /context canceled/i;

/** The usual ends of a program, for people who never saw an exit code. */
export function whyItStopped(code: number | null | undefined, message = "", outOfMemory = false): string {
  if (outOfMemory || /out of memory|oom/i.test(message)) return "It needed more memory than it may use, so it was stopped";
  if (/no such image|not found: manifest|failed to resolve reference .*: not found|pull access denied|manifest unknown|repository does not exist/i.test(message)) return "Its image doesn't exist or isn't public";
  if (/network \S+ not found/i.test(message)) return "The network it was made with is gone. Deploying it again gives it a new one, but a network that somebody made by hand has to be made by hand again";
  if (/port.*(?:already (?:allocated|in use))|address already in use/i.test(message)) return "The port it wants on this computer is used by something else";
  if (/no suitable node/i.test(message)) return /insufficient resources/i.test(message)
    ? "This computer doesn't have the memory or processor that its settings reserve" : "Docker found no place that fits its settings";
  if (/invalid mount config|bind source path does not exist/i.test(message)) return "A folder it needs doesn't exist";
  if (/unhealthy|health ?check/i.test(message)) return "It runs, but its own health check says it doesn't work";
  if (/executable file not found|no such file or directory/i.test(message) || code === 127) return "Its start command doesn't exist in the image";
  if (code === 126 || /permission denied/i.test(message)) return "It isn't allowed to run its start command";
  if (code === 137) return "It was killed, usually because it needed too much memory";
  // The old copy was gone before the registry had answered Docker about the image, and Docker takes that for a failure.
  if (CALLED_OFF.test(message)) return "It was called off before it began, as it happens when this computer is very busy. Try again";
  // Docker gave up before the program ran, and says why.
  const [words] = message.trim().split("\n");
  if (words && (!code || code === 128)) return `It can't be started: ${words.length > 300 ? `${beginningOf(words, 300)}…` : words}`;
  if (!code) return "It ends by itself instead of staying on";
  return `It stops with an error (code ${code})`;
}

function stateOfTasks(tasks: SwarmTask[], since: number, which: Which): RunState {
  const at = (time?: string) => (time ? Date.parse(time) : 0);
  const version = ({ ServiceID, Spec }: SwarmTask) => JSON.stringify([ServiceID, Spec]);
  const newest = [...tasks].sort((a, b) => at(b.Status?.Timestamp) - at(a.Status?.Timestamp));
  const up = newest.filter(({ Status, DesiredState }) => Status?.State === "running" && DesiredState === "running");
  const running = new Set(up.map(version));
  /**
   * Whether somebody has put a newer version online since. What Docker puts back by itself was there before.
   * Its copies from then may be forgotten, because Docker remembers only five. The count is lower in any case.
   */
  const isReplaced = (task: SwarmTask) => {
    const known = new Set(tasks.filter(({ CreatedAt }) => at(CreatedAt) <= at(task.CreatedAt)).map(version));
    return tasks.some((other) => other.ServiceID === task.ServiceID && !known.has(version(other)) && (other.Spec?.ForceUpdate ?? 0) >= (task.Spec?.ForceUpdate ?? 0));
  };
  /** Docker also calls a start off because it has another copy for that place. That says nothing about a version that runs. */
  const isSpare = (task: SwarmTask) => CALLED_OFF.test(task.Status?.Err ?? "") && running.has(version(task));
  const stopped = newest.filter((task) =>
    // "complete": it ended without an error, although it should stay on.
    at(task.CreatedAt) >= since && ["failed", "rejected", "complete"].includes(task.Status?.State ?? "") && !isReplaced(task) && !isSpare(task));
  const chosen = which === "last" ? stopped[0] : [...stopped].sort((a, b) => at(a.CreatedAt) - at(b.CreatedAt))[0];
  const status = chosen?.Status;
  return {
    running: up.length,
    wanted: tasks.filter(({ DesiredState }) => DesiredState === "running").length,
    leaving: tasks.filter(({ Status, DesiredState }) => Status?.State === "running" && DesiredState === "shutdown").length,
    stopped: stopped.length,
    lastStop: stopped.length ? at(stopped[0].Status?.Timestamp) : null,
    upSince: up.length ? Math.max(...up.map(({ Status }) => at(Status?.Timestamp))) : null,
    reason: chosen ? whyItStopped(status?.ContainerStatus?.ExitCode, status?.Err) : null,
    container: status?.ContainerStatus?.ContainerID || null,
    up: up[0]?.Status?.ContainerStatus?.ContainerID || null,
    wentBack: stopped.length > 0 && stopped.every((task) => !running.has(version(task)) && up.some(({ ServiceID }) => ServiceID === task.ServiceID)),
    ...(chosen?.Spec?.RestartPolicy?.Condition === "none" && { once: true }),
  };
}

/** `since`: only stops after this time count, usually the start of the last deployment. `part`: only this one of a stack. */
export async function readRunState(
  { kind, appName, composeType, part }: { kind: ServiceKind; appName: string; composeType?: string | null; part?: string }, since = 0, which: Which = "last",
): Promise<RunState> {
  if (kind !== "compose" || composeType === "stack") {
    const label = composeType !== "stack" ? { service: [appName] } : part ? { service: [`${appName}_${part}`] } : { label: [`com.docker.stack.namespace=${appName}`] };
    try {
      return stateOfTasks(await within(docker.listTasks({ filters: label })) as SwarmTask[], since, which);
    } catch (error) {
      // Before the first deployment Docker doesn't know the service.
      if (error && typeof error === "object" && "statusCode" in error && error.statusCode === 404) {
        return { running: 0, wanted: 0, leaving: 0, stopped: 0, lastStop: null, upSince: null, reason: null, container: null, up: null, wentBack: false };
      }
      throw error;
    }
  }
  const list = await within(listContainers(docker, { all: true, filters: { label: [`com.docker.compose.project=${appName}`, ...(part ? [`com.docker.compose.service=${part}`] : [])] } }));
  const details = await Promise.all(list.map(({ Id }) => within(docker.getContainer(Id).inspect()).catch(() => null)));
  const known = details.filter((item) => item !== null);
  // A helper that did its work and ended without an error is not a problem.
  const failed = known.filter(({ State, RestartCount }) => (State.Restarting || (!State.Running && State.ExitCode !== 0) || RestartCount > 0)
    && Date.parse(State.FinishedAt) >= since)
    .sort((a, b) => Date.parse(b.State.FinishedAt) - Date.parse(a.State.FinishedAt));
  const last = which === "last" ? failed[0] : failed.at(-1);
  const up = known.filter(({ State }) => State.Running && !State.Restarting).sort((a, b) => Date.parse(b.State.StartedAt) - Date.parse(a.State.StartedAt));
  return {
    // Compose stops a container before it starts the new one.
    running: up.length, wanted: known.filter(({ State }) => State.Running || State.ExitCode !== 0).length, leaving: 0,
    stopped: failed.reduce((sum, { RestartCount }) => sum + Math.max(1, RestartCount), 0),
    lastStop: failed[0] ? Date.parse(failed[0].State.FinishedAt) : null,
    upSince: up.length ? Math.max(...up.map(({ State }) => Date.parse(State.StartedAt))) : null,
    reason: last ? whyItStopped(last.State.ExitCode, last.State.Error, last.State.OOMKilled) : null,
    container: last?.Id ?? null,
    up: up[0]?.Id ?? null,
    wentBack: false,
    ...(last?.State.Status === "exited" && ["", "no"].includes(last.HostConfig.RestartPolicy?.Name ?? "")
      && Date.parse(last.State.FinishedAt) - Date.parse(last.State.StartedAt) < WORKED_MS && { once: true }),
  };
}

/** The end of a container's log, also after it stopped. Not cleaned of passwords. */
export async function lastLines(container: string, lines = 60): Promise<ExportLogLine[]> {
  try {
    return parseDockerLogLines(await within(docker.getContainer(container).logs({ stdout: true, stderr: true, follow: false, timestamps: true, tail: lines })));
  } catch {
    return [];
  }
}

export const lastWords = async (container: string): Promise<string> => (await lastLines(container)).map(({ text }) => text).join("\n").trim();
