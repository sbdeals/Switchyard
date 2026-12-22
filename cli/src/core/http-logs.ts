import type { SwitchyardConfig } from "./config.js";
import { docker, type RunOptions, type RunResult } from "./docker.js";
import { UserError } from "./errors.js";
import { sha256 } from "./util.js";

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
function runHelper(action: "configure" | "acknowledge", runDocker: Runner): Promise<RunResult> {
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
export function renderHttpLogsRotation(sourcePath: string, fileId = "") {
  if (sourcePath !== DEDICATED && sourcePath !== LEGACY) throw new UserError("Unsupported HTTP access log path.");
  const legacy = sourcePath === LEGACY;
  const mount = legacy
    ? `type=bind,source=${LEGACY},target=/logs/access.log`
    : `type=bind,source=${ROOT}/dynamic/switchyard-access,target=/logs`;
  const command = ["node", "--input-type=module", "-e", __HTTP_LOGS_ROTATE_SCRIPT__, "rotate", "--path", "/logs/access.log", ...(legacy ? ["--archive", "false"] : [])];
  // Same serialization as scripts/http-logs.sh, including the final newline.
  const hash = sha256([IMAGE, ...ISOLATION, mount, ...command, legacy ? fileId : ""].join("\n") + "\n");
  return {
    hash,
    runArgs: ["run", "-d", "--name", HTTP_LOGS_CONTAINER, "--restart", "unless-stopped", ...ISOLATION,
      "--mount", mount, "-l", "switchyard.managed=true", "-l", `${HASH_LABEL}=${hash}`, IMAGE, ...command],
  };
}

/**
 * Operates on Docker-daemon paths on both Linux and Desktop, without needing
 * host Node/Python/YAML packages. The same helper powers the standalone script.
 * Unsupported operator config is preserved and reported with the reader off.
 */
export async function ensureHttpLogs(
  cfg: SwitchyardConfig,
  log: (message: string) => void,
  runDocker: Runner = docker,
): Promise<HttpLogsResult> {
  cfg.httpLogsSource = "";
  cfg.httpLogsFileId = "";
  if (!cfg.httpLogs) {
    log("HTTP logs off (--no-http-logs); existing Traefik logging and retention are preserved.");
    return { enabled: false, changed: false };
  }
  const configured = await runHelper("configure", runDocker);
  if (configured.code === 125) {
    // Docker's own code: the helper never ran, for example because its image can't be downloaded.
    const reason = /^docker: (.+)/m.exec(configured.stderr)?.[1] ?? "no reason given.";
    throw new UserError(`Docker could not start the HTTP log helper: ${reason}\nRe-run \`switchyard up\` later, or with --no-http-logs.`);
  }
  if (configured.code !== 0) {
    // Do not echo parser or Docker output: static YAML may contain secrets.
    throw new UserError("HTTP log configuration failed; existing settings were preserved. Check the Traefik config and Docker permissions, or retry with --no-http-logs.");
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
  if (!result.enabled) {
    log(`HTTP logs off: ${result.reason || "Traefik config is not available yet; rerun switchyard up after deploying an app."}`);
    return result;
  }
  const plan = renderHttpLogsRotation(result.sourcePath!, result.fileId);
  const current = await runDocker(["inspect", HTTP_LOGS_CONTAINER, "--format", `{{ index .Config.Labels "${HASH_LABEL}" }}|{{ .State.Running }}`]);
  if (current.code !== 0 || current.stdout.trim() !== `${plan.hash}|true`) {
    if (current.code === 0 && (await runDocker(["rm", "-f", HTTP_LOGS_CONTAINER])).code !== 0) {
      throw new UserError("Could not replace the HTTP log retention container.");
    }
    if ((await runDocker(plan.runArgs)).code !== 0) {
      throw new UserError("Could not start HTTP log retention. Retry switchyard up before enabling traffic.");
    }
  }
  if (result.changed || result.restartRequired) {
    for (const container of ["dokploy-traefik", "switchyard-traefik"]) {
      const inspected = await runDocker(["inspect", container, "--format", "{{.State.Running}}"]);
      if (inspected.code === 0 && inspected.stdout.trim() === "true") {
        log(`Restarting ${container} to apply HTTP logging.`);
        // While it waits for open connections, Traefik lets no new visitors in. Docker's default is ten seconds.
        if ((await runDocker(["restart", "-t", "3", container])).code !== 0) {
          throw new UserError(`HTTP logging is configured but ${container} could not restart. Restart it to apply the static config.`);
        }
      }
    }
    const acknowledged = await runHelper("acknowledge", runDocker);
    if (acknowledged.code !== 0) throw new UserError("Could not acknowledge HTTP log configuration; retry switchyard up.");
  }
  cfg.httpLogsSource = result.sourcePath!;
  cfg.httpLogsFileId = result.fileId || "";
  log(`HTTP logs on (${result.sourcePath}; bounded retention enabled).`);
  return result;
}
