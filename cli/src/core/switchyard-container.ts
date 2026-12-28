import type { SwitchyardConfig } from "./config.js";
import {
  HTTP_LOGS_CONTAINER_DIR,
  HTTP_LOGS_CONTAINER_PATH,
  HTTP_LOGS_SOURCE,
  LEGACY_HTTP_LOGS_SOURCE,
  metricsStoreUrl,
  validateConfigHttpLogs,
  validateConfigPorts,
} from "./config.js";
import { docker, dockerInherit, dockerOk } from "./docker.js";
import { UserError } from "./errors.js";
import { DATA_VOLUME_NAME } from "./switchyard-data.js";
import { sha256, sleep } from "./util.js";

export const CONTAINER_NAME = "switchyard";
export const NETWORK_NAME = "dokploy-network";
const HASH_LABEL = "switchyard.config-hash";

export interface ContainerPlan {
  image: string;
  bindHost: string;
  runArgs: string[];
  /** Secret values inherited by Docker's name-only -e flags. */
  runEnv: Record<string, string>;
  /** Fingerprint of everything that affects the running container. */
  hash: string;
}

/**
 * Render the desired `docker run` for the dashboard container. Deterministic:
 * the hash only changes when config that matters to the container changes,
 * which is what makes `up` idempotent and `config set` a targeted recreate.
 */
export function renderContainer(cfg: SwitchyardConfig, cliVersion: string): ContainerPlan {
  validateConfigHttpLogs(cfg);
  const tag = cfg.imageTag || cliVersion;
  const image = `${cfg.image}:${tag}`;
  const bindHost = cfg.expose ? "0.0.0.0" : "127.0.0.1";
  const env: Record<string, string> = {
    DOKPLOY_URL: cfg.dokployUrlInContainer,
    // Host-facing origin for URLs that leave the server (deploy webhooks,
    // browser links) — a Git host or browser can't resolve the service-DNS
    // URL. The dashboard also keeps it as an auth-Origin fallback for older
    // Dokploy builds, which only trust host-facing origins (current builds
    // trust the request Host instead; the dashboard probes both).
    DOKPLOY_ORIGIN: `http://localhost:${cfg.dokployPort}`,
    DOKPLOY_EMAIL: cfg.adminEmail,
    DOKPLOY_PASSWORD: cfg.adminPassword,
    // Signs the dashboard's session cookie. Part of the spec, so it folds into
    // the config-hash: rotating it recreates the container (and logs users out).
    SWITCHYARD_SESSION_SECRET: cfg.sessionSecret,
    // Durable observability store (persist metrics/logs, threshold alerts).
    // Empty when disabled → the dashboard runs persistence-off. Part of `env`,
    // so it is folded into the config-hash and keeps `up` idempotent.
    SWITCHYARD_STORE_URL: metricsStoreUrl(cfg),
    // The dashboard keeps its files in this file's folder, on the data volume.
    // (The name is from the chat that was built in until 0.2.0.)
    SWITCHYARD_AGENT_KEY_FILE: "/app/data/agent-key.json",
  };
  // Host IP for auto-URL on app deploys. Only set on Linux (Traefik managed);
  // its presence is the dashboard's signal that auto-URL is safe. Added only
  // when non-empty so an unset value leaves the hash (and Docker Desktop
  // containers) unchanged; a changed IP recreates the container.
  if (cfg.hostIp) env.SWITCHYARD_HOST_IP = cfg.hostIp;
  // A zero marks a desktop installation with local routing turned off.
  if (cfg.localIngress === true || cfg.platform === "docker-desktop") {
    env.SWITCHYARD_LOCAL_HTTP_PORT = cfg.localIngress === true ? String(cfg.localIngressHttpPort) : "0";
  }
  // Only add the TLS opt-in when enabled, preserving existing default hashes.
  if (cfg.assumeHttps) env.SWITCHYARD_ASSUME_HTTPS = "1";
  // --mount fails if the provisioned source is missing, avoiding Docker's -v
  // behaviour of silently creating a directory in place of a missing file.
  const httpLogsMount = cfg.httpLogs && cfg.httpLogsSource
    ? cfg.httpLogsSource === HTTP_LOGS_SOURCE
      ? `type=bind,source=/etc/dokploy/traefik/dynamic/switchyard-access,target=${HTTP_LOGS_CONTAINER_DIR},readonly`
      : `type=bind,source=${cfg.httpLogsSource},target=${HTTP_LOGS_CONTAINER_PATH},readonly`
    : "";
  if (httpLogsMount) {
    env.SWITCHYARD_NETWORK_LOGS = "1";
    env.SWITCHYARD_NETWORK_LOGS_PATH = HTTP_LOGS_CONTAINER_PATH;
  }
  const runEnv: Record<string, string> = {
    DOKPLOY_PASSWORD: cfg.adminPassword,
    SWITCHYARD_SESSION_SECRET: cfg.sessionSecret,
    SWITCHYARD_STORE_URL: metricsStoreUrl(cfg),
  };
  const spec = {
    image,
    network: NETWORK_NAME,
    publish: `${bindHost}:${cfg.dashboardPort}:3001`,
    socket: "/var/run/docker.sock:/var/run/docker.sock",
    data: `${DATA_VOLUME_NAME}:/app/data`,
    env,
    restart: "unless-stopped",
    // Preserve the existing fingerprint until logs are actually provisioned.
    ...(httpLogsMount ? { httpLogsMount } : {}),
    ...(httpLogsMount && cfg.httpLogsSource === LEGACY_HTTP_LOGS_SOURCE ? { httpLogsFileId: cfg.httpLogsFileId } : {}),
  };
  const hash = sha256(JSON.stringify(spec));
  const runArgs = [
    "run",
    "-d",
    "--name",
    CONTAINER_NAME,
    "--restart",
    spec.restart,
    "--network",
    spec.network,
    "-p",
    spec.publish,
    "-v",
    spec.socket,
    "-v",
    spec.data,
    ...(httpLogsMount ? ["--mount", httpLogsMount] : []),
    ...Object.entries(env).flatMap(([k, v]) => ["-e", k in runEnv ? k : `${k}=${v}`]),
    "-l",
    "switchyard.managed=true",
    "-l",
    `${HASH_LABEL}=${hash}`,
    image,
  ];
  return { image, bindHost, runArgs, runEnv, hash };
}

export type EnsureResult = "unchanged" | "created" | "recreated";

/** Leave stopped and independently managed dashboards alone on proxy changes. */
async function runningDashboardId(): Promise<string | undefined> {
  const result = await docker([
    "container", "inspect", CONTAINER_NAME, "--format",
    '{{.Id}}|{{.State.Running}}|{{index .Config.Labels "switchyard.managed"}}',
  ]);
  if (result.code === 0) return /^([a-f0-9]{64})\|true\|true$/.exec(result.stdout.trim())?.[1];
}

export async function ensureSwitchyard(
  cfg: SwitchyardConfig,
  cliVersion: string,
  log: (msg: string) => void,
  options: { refreshRunningOnly?: boolean } = {},
): Promise<EnsureResult> {
  const runningId = options.refreshRunningOnly ? await runningDashboardId() : undefined;
  if (options.refreshRunningOnly && !runningId) return "unchanged";
  validateConfigPorts(cfg);
  const plan = renderContainer(cfg, cliVersion);

  const network = await docker(["network", "inspect", NETWORK_NAME, "--format", "{{.Id}}"]);
  if (network.code !== 0) {
    throw new UserError(
      `Network ${NETWORK_NAME} does not exist — the Dokploy install looks incomplete. Re-run \`switchyard up\`.`,
    );
  }

  const existing = await docker([
    "inspect",
    CONTAINER_NAME,
    "--format",
    `{{ index .Config.Labels "${HASH_LABEL}" }}|{{ .State.Running }}|{{ with index .NetworkSettings.Networks "${NETWORK_NAME}" }}{{ .NetworkID }}{{ end }}`,
  ]);
  const exists = existing.code === 0;
  // Leaving the Swarm deletes the network. A new one has the same name, but nobody reaches this container through it.
  if (existing.stdout.trim() === `${plan.hash}|true|${network.stdout.trim()}`) return "unchanged";

  // Pull first so the old container keeps serving until the swap.
  log(`Pulling ${plan.image} ...`);
  const pulled = (await dockerInherit(["pull", plan.image])) === 0;
  if (!pulled) {
    const haveLocal = await dockerOk(["image", "inspect", plan.image]);
    if (haveLocal) {
      log(`Pull failed; using the local ${plan.image} image.`);
    } else {
      throw new UserError(
        `Could not pull ${plan.image} and no local copy exists.\n` +
          `  - published releases: re-run with \`--tag latest\`\n` +
          `  - from a repo checkout: docker build -t ${plan.image} dashboard/`,
      );
    }
  }

  // Recheck after the pull and remove by ID so a replacement that took the
  // same name cannot be deleted by this refresh.
  if (runningId && (!exists || await runningDashboardId() !== runningId)) return "unchanged";
  if (exists) {
    const removed = await docker(["rm", "-f", runningId ?? CONTAINER_NAME]);
    if (removed.code !== 0) {
      throw new UserError("Could not remove the existing Switchyard container; replacement aborted. Check `docker ps -a` before retrying.");
    }
  }
  const res = await docker(plan.runArgs, { env: { ...process.env, ...plan.runEnv } });
  if (res.code !== 0) {
    throw new UserError(`docker run for ${CONTAINER_NAME} failed:\n${res.stderr.trim()}`);
  }
  return exists ? "recreated" : "created";
}

/** A tag in the config names the dashboard's image, whatever version Switchyard itself has. */
export function oldDashboardNote(cfg: SwitchyardConfig, version: string | undefined, cliVersion: string): string {
  if (!cfg.imageTag || !version || !/^\d/.test(version) || version.localeCompare(cliVersion, "en", { numeric: true }) >= 0) return "";
  return `The dashboard stays on version ${version}, because your settings name its image (imageTag: ${cfg.imageTag}). To get version ${cliVersion}: \`switchyard config set imageTag ""\`.`;
}

export interface HealthReport {
  shallow: boolean;
  /** What the running dashboard says about itself: "0.3.0", or "dev" for an image without a version. */
  version?: string;
  deep: boolean;
  deepError?: string;
}

/** Poll the shallow health endpoint, then verify Dokploy reachability. */
export async function waitSwitchyardHealthy(
  dashboardPort: number,
  timeoutMs = 120_000,
): Promise<HealthReport> {
  const base = `http://127.0.0.1:${dashboardPort}`;
  const start = Date.now();
  let shallow = false;
  let version: string | undefined;
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(4000) });
      if (res.ok) {
        shallow = true;
        version = ((await res.json().catch(() => ({}))) as { version?: string }).version;
        break;
      }
    } catch {
      /* not up yet */
    }
    await sleep(2000);
  }
  if (!shallow) return { shallow: false, deep: false };

  // After a restart of the server, Dokploy answers some seconds before Docker's network knows its name.
  for (const from = Date.now(); ; await sleep(2000)) {
    const deepError = await dokployError(base);
    if (!deepError || !/fetch failed|timeout/i.test(deepError) || Date.now() - from > 60_000) {
      return { shallow: true, version, deep: !deepError, deepError };
    }
  }
}

/** Why the dashboard can't use Dokploy, or undefined if it can. */
async function dokployError(base: string): Promise<string | undefined> {
  try {
    const res = await fetch(`${base}/api/health?deep=1`, { signal: AbortSignal.timeout(30000) });
    if (res.ok) return undefined;
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    return body.error || `HTTP ${res.status}`;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}
