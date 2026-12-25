import { readFileSync } from "node:fs";

import type { SwitchyardConfig } from "./config.js";
import { docker, type RunOptions, type RunResult } from "./docker.js";
import { UserError } from "./errors.js";
import { sha256, sleep } from "./util.js";

declare const __HTTP_LOGS_SCRIPT__: string;
declare const __HTTP_LOGS_ROTATE_SCRIPT__: string;

export const HTTP_LOGS_CONTAINER = "switchyard-http-logs";
const IMAGE = "node:22-alpine";
const ROOT = "/etc/dokploy/traefik";
const DEDICATED = `${ROOT}/dynamic/switchyard-access/access.log`;
const LEGACY = `${ROOT}/dynamic/access.log`;
const HASH_LABEL = "switchyard.config-hash";
const ISOLATION = ["--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "64", "--memory", "128m", "--log-opt", "max-size=1m", "--log-opt", "max-file=2"];

export interface HttpLogsResult {
  enabled: boolean;
  changed: boolean;
  restartRequired?: boolean;
  sourcePath?: string;
  fileId?: string;
  reason?: string;
}

type Runner = (args: string[], opts?: RunOptions) => Promise<RunResult>;

/** Runs the helper in the daemon's VM. It's too long for an argument on Windows, so it comes
 * through the input, and it starts once it's complete: nobody has to close the input for that. */
function runHelper(action: "configure" | "remove" | "acknowledge", runDocker: Runner): Promise<RunResult> {
  const start = [
    `const parts = []; let missing = ${Buffer.byteLength(__HTTP_LOGS_SCRIPT__)};`,
    "for await (const part of process.stdin) { parts.push(part); if ((missing -= part.length) <= 0) break; }",
    'await import("data:text/javascript;base64," + Buffer.concat(parts).toString("base64"));',
  ].join("\n");
  return runDocker([
    "run", "--rm", "-i", ...ISOLATION,
    "-v", `${ROOT}:${ROOT}`,
    IMAGE, "node", "--input-type=module", "-e", start, action, "--root", ROOT,
  ], { input: __HTTP_LOGS_SCRIPT__, keepInputOpen: true });
}

/** Pure, deterministic companion spec. No socket, network, or dynamic directory. */
export function renderHttpLogsRotation(sourcePath = DEDICATED, fileId = "") {
  if (sourcePath !== DEDICATED && sourcePath !== LEGACY) throw new UserError("Unsupported HTTP access log path.");
  const legacy = sourcePath === LEGACY;
  const mount = legacy
    ? `type=bind,source=${LEGACY},target=/logs/access.log`
    : `type=bind,source=${ROOT}/dynamic/switchyard-access,target=/logs`;
  const command = ["node", "--input-type=module", "-e", __HTTP_LOGS_ROTATE_SCRIPT__, "rotate", "--path", "/logs/access.log"];
  // A single-file mount follows the inode and cannot write a sibling archive.
  if (legacy) command.push("--archive", "false");
  // Same serialization as scripts/http-logs.sh, including the final newline.
  const hash = sha256([IMAGE, ...ISOLATION, mount, ...command, legacy ? fileId : ""].join("\n") + "\n");
  return {
    hash,
    runArgs: ["run", "-d", "--name", HTTP_LOGS_CONTAINER, "--restart", "unless-stopped", ...ISOLATION,
      "--mount", mount, "-l", "switchyard.managed=true", "-l", `${HASH_LABEL}=${hash}`, IMAGE, ...command],
  };
}

/** Lets the helper change Traefik's settings, and checks its answer. */
async function changeTraefikConfig(action: "configure" | "remove", runDocker: Runner): Promise<HttpLogsResult> {
  const configured = await runHelper(action, runDocker);
  const failed = action === "configure" ? "HTTP logs are off for now" : "Traefik still records visits to your sites";
  if (configured.code === 125) {
    // Docker's own code: the helper never ran, for example because its image can't be downloaded.
    const reason = /^docker: (.+)/m.exec(configured.stderr)?.[1] ?? "no reason given.";
    throw new UserError(`${failed}, because Docker couldn't start a helper (${IMAGE}): ${reason}\nSwitchyard tries again next time.`);
  }
  if (configured.code !== 0) {
    // Do not echo parser or Docker output: static YAML may contain secrets.
    throw new UserError(`${failed}, because the helper for that failed. Switchyard tries again next time.`);
  }
  let result: HttpLogsResult;
  try {
    result = JSON.parse(configured.stdout);
    if (typeof result.enabled !== "boolean" || typeof result.changed !== "boolean") throw new Error();
    if (result.restartRequired !== undefined && typeof result.restartRequired !== "boolean") throw new Error();
    if (result.fileId !== undefined && (typeof result.fileId !== "string" ||
      (result.fileId !== "" && (!/^\d+:\d+$/.test(result.fileId) || result.fileId.trim() !== result.fileId)))) throw new Error();
    if (result.enabled && result.sourcePath !== DEDICATED && result.sourcePath !== LEGACY) throw new Error();
    if (result.enabled && result.sourcePath === LEGACY && !/^\d+:\d+$/.test(result.fileId || "")) throw new Error();
  } catch {
    throw new UserError("Invalid HTTP log helper result; dashboard log access remains disabled.");
  }
  return result;
}

/** Traefik's settings on Linux. On Windows and macOS, they're in Docker's virtual machine. */
function traefikSettings(): string {
  try {
    return readFileSync(`${ROOT}/traefik.yml`, "utf8");
  } catch {
    return "";
  }
}

/** Older installs run Dokploy's Traefik as a service. */
async function isService(name: string, runDocker: Runner): Promise<boolean> {
  return (await runDocker(["service", "ps", name, "--filter", "desired-state=running", "--quiet"])).stdout.trim() !== "";
}

async function runningProxies(runDocker: Runner): Promise<string[]> {
  const running = [];
  for (const name of ["dokploy-traefik", "switchyard-traefik"]) {
    const inspected = await runDocker(["inspect", name, "--format", "{{.State.Running}}"]);
    if (inspected.code === 0 && inspected.stdout.trim() === "true") running.push(name);
  }
  if (!running.length && await isService("dokploy-traefik", runDocker)) running.push("dokploy-traefik");
  return running;
}

/** Docker starts a program that fails again and again, so one look isn't enough. */
export async function staysUp(name: string, runDocker: Runner = docker, waitMs = 5_000): Promise<boolean> {
  const look = async () => (await runDocker(["container", "inspect", name, "--format", "{{.State.Status}} {{.State.StartedAt}}"])).stdout.trim();
  const before = await look();
  if (!before.startsWith("running ")) return false;
  await sleep(waitMs);
  return (await look()) === before;
}

/** Restarts Traefik, so that it reads its settings. Returns its name if that fails, or if it doesn't stay up. */
async function restartProxies(names: string[], log: (message: string) => void, runDocker: Runner, waitMs?: number): Promise<string | undefined> {
  let failed: string | undefined;
  const services: string[] = [];
  for (const name of names) {
    log(`Restarting ${name}. Your sites can't be reached for a moment.`);
    // While it waits for open connections, Traefik lets no new visitors in. Docker's default is ten seconds.
    if ((await runDocker(["restart", "-t", "3", name])).code === 0) continue;
    // Docker waits here until the service stays up.
    if (await isService(name, runDocker) && (await runDocker(["service", "update", "--force", "--quiet", name])).code === 0) services.push(name);
    else failed ??= name;
  }
  for (const name of names) if (!failed && !services.includes(name) && !(await staysUp(name, runDocker, waitMs))) failed = name;
  return failed;
}

/** Stops what `ensureHttpLogs` has switched on. A log that somebody else set up stays. */
async function stopRecording(log: (message: string) => void, runDocker: Runner, waitMs?: number, proxies?: string[]): Promise<void> {
  const result = await changeTraefikConfig("remove", runDocker);
  if (!result.enabled) throw new UserError(`Couldn't stop Traefik from recording visits to your sites. ${result.reason}`);
  if (result.changed || result.restartRequired) {
    const failed = await restartProxies(proxies ?? await runningProxies(runDocker), log, runDocker, waitMs);
    if (failed) throw new UserError(`Traefik, which serves your sites, didn't restart properly. \`docker logs ${failed}\` says why.`);
    await runHelper("acknowledge", runDocker);
  }
  // Last: it limits the size of the log for as long as Traefik writes to it.
  await runDocker(["rm", "-f", HTTP_LOGS_CONTAINER]);
}

/**
 * Operates on Docker-daemon paths on both Linux and Desktop, without needing
 * host Node/Python/YAML packages. The same helper powers the standalone script.
 * Unsupported operator config is preserved and reported with the reader off.
 * An extra: when it fails, callers show the message and go on.
 */
export async function ensureHttpLogs(
  cfg: SwitchyardConfig,
  log: (message: string) => void,
  runDocker: Runner = docker,
  waitMs?: number,
  readSettings = traefikSettings,
): Promise<HttpLogsResult> {
  const { httpLogsSource } = cfg;
  cfg.httpLogsSource = "";
  cfg.httpLogsFileId = "";
  if (!cfg.httpLogs) {
    // Its container is there for as long as Traefik records, except after `switchyard down`.
    // `make up` switches it on without a note in our config.
    if (httpLogsSource === DEDICATED || readSettings().includes(DEDICATED) || (await runDocker(["inspect", HTTP_LOGS_CONTAINER])).code === 0) {
      await stopRecording(log, runDocker, waitMs).catch((error) => {
        cfg.httpLogsSource = httpLogsSource; // Traefik may still record, so the next `up` has to try again.
        throw error;
      });
      log(httpLogsSource === LEGACY
        ? "Switchyard HTTP logs are off. Dokploy still manages its Requests log."
        : `HTTP logs are off. What was recorded before is still in ${ROOT}/dynamic/switchyard-access on the server. Delete that folder if you don't need it.`);
    } else log("HTTP logs are off.");
    return { enabled: false, changed: false };
  }
  const result = await changeTraefikConfig("configure", runDocker);
  if (!result.enabled) {
    log(`HTTP logs off: ${result.reason || "Traefik config is not available yet; rerun switchyard up after deploying an app."}`);
    return result;
  }
  const plan = renderHttpLogsRotation(result.sourcePath, result.fileId);
  const current = await runDocker(["inspect", HTTP_LOGS_CONTAINER, "--format", `{{ index .Config.Labels "${HASH_LABEL}" }}|{{ .State.Running }}`]);
  if (current.code !== 0 || current.stdout.trim() !== `${plan.hash}|true`) {
    if (current.code === 0 && (await runDocker(["rm", "-f", HTTP_LOGS_CONTAINER])).code !== 0) {
      throw new UserError(`HTTP logs are off for now, because Docker couldn't replace the container ${HTTP_LOGS_CONTAINER}. Switchyard tries again next time.`);
    }
    if ((await runDocker(plan.runArgs)).code !== 0) {
      // Traefik only reads its settings when it starts, so it doesn't know new ones yet: no restart for them.
      await stopRecording(log, runDocker, waitMs, result.changed ? [] : undefined);
      throw new UserError("HTTP logs are off for now, because the container that limits their size didn't start. Switchyard tries again next time.");
    }
  }
  const proxies = await runningProxies(runDocker);
  let message = proxies.length
    ? `HTTP logs on (${result.sourcePath}; bounded retention enabled).`
    : "HTTP logs are switched on, but nothing is recorded, because Traefik isn't running.";
  if (result.changed || result.restartRequired) {
    if (await restartProxies(proxies, log, runDocker, waitMs)) {
      await stopRecording(log, runDocker, waitMs, proxies);
      cfg.httpLogs = false; // Or the next `up` would take the sites down again.
      throw new UserError("HTTP logs are off, because Traefik didn't keep running with them. Its old settings are back, and it runs again. To try once more: `switchyard up --http-logs`.");
    }
    const acknowledged = await runHelper("acknowledge", runDocker);
    if (acknowledged.code !== 0) throw new UserError("Could not acknowledge HTTP log configuration; retry switchyard up.");
    // scripts/http-logs.sh says the same.
    const visits = "records each visit to your sites, with the time, the full address and the visitor's IP address.";
    message = proxies.length
      ? `HTTP logs are on: from now on, Traefik ${visits} It keeps about 20 MB in ${ROOT}/dynamic/switchyard-access. To stop it: \`npx switchyard-cli@latest up --no-http-logs\`.`
      : `HTTP logs are ready. Nothing is recorded yet, because Traefik isn't running. Once it runs, it ${visits} If you don't want that: \`npx switchyard-cli@latest up --no-http-logs\`.`;
  }
  cfg.httpLogsSource = result.sourcePath!;
  cfg.httpLogsFileId = result.fileId || "";
  log(result.sourcePath === LEGACY
    ? "Switchyard truncates Dokploy's Requests log in place above 10 MiB without keeping an archive."
    : message);
  return result;
}
