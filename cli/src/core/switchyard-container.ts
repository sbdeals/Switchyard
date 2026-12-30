import { totalmem } from "node:os";
import { checkAgentBackup } from "./agent-containers.js";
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
import { docker, dockerInherit, dockerOk, usingColima } from "./docker.js";
import { UserError } from "./errors.js";
import { DATA_VOLUME_NAME } from "./switchyard-data.js";
import { sha256, sleep } from "./util.js";

export const CONTAINER_NAME = "switchyard";
export const NETWORK_NAME = "dokploy-network";
// Same bridge and ownership label as dashboard/src/agent/lib/containers.ts.
export const CORE_NETWORK = "switchyard-core";
const MANAGED_LABEL = "switchyard.managed";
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
export function renderContainer(cfg: SwitchyardConfig, cliVersion: string, colima = false): ContainerPlan {
  validateConfigHttpLogs(cfg);
  const tag = cfg.imageTag || cliVersion;
  const image = `${cfg.image}:${tag}`;
  const bindHost = cfg.expose ? "0.0.0.0" : "127.0.0.1";
  const optionalSecrets = {
    ...(cfg.dokployKey ? { DOKPLOY_KEY: cfg.dokployKey } : {}),
    ...(cfg.proxy ? { SWITCHYARD_UPSTREAM_PROXY: cfg.proxy } : {}),
  };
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
    ...optionalSecrets,
    // Signs the dashboard's session cookie. Part of the spec, so it folds into
    // the config-hash: rotating it recreates the container (and logs users out).
    SWITCHYARD_SESSION_SECRET: cfg.sessionSecret,
    // Durable observability store (persist metrics/logs, threshold alerts).
    // Empty when disabled → the dashboard runs persistence-off. Part of `env`,
    // so it is folded into the config-hash and keeps `up` idempotent.
    SWITCHYARD_STORE_URL: metricsStoreUrl(cfg),
    // The dashboard and Agent store their files beside this path on the same durable volume.
    SWITCHYARD_AGENT_KEY_FILE: "/app/data/agent-key.json",
  };
  // Host IP for auto-URL on app deploys. Only set on Linux (Traefik managed);
  // its presence is the dashboard's signal that auto-URL is safe. Added only
  // when non-empty so an unset value leaves the hash (and Docker Desktop
  // containers) unchanged; a changed IP recreates the container.
  if (cfg.hostIp) env.SWITCHYARD_HOST_IP = cfg.hostIp;
  if (process.env.SWITCHYARD_RECOVERY === "1") env.SWITCHYARD_RECOVERY = "1";
  const extraHosts: string[] = [];
  // Agent links on Desktop use the opt-in local router. Linux has its own Traefik on port 80.
  if (cfg.platform === "docker-desktop") {
    if (colima) {
      // Containers can lack Lima's DNS. Saved model URLs may still use Docker's alias.
      env.SWITCHYARD_MODEL_HOST = "host.lima.internal";
      extraHosts.push("host.lima.internal:host-gateway", "host.docker.internal:host-gateway");
    }
    if (!cfg.localIngress) env.SWITCHYARD_LOCAL_INGRESS = "off";
    else if (cfg.localIngressHttpPort !== 80) env.SWITCHYARD_APPS_PORT = String(cfg.localIngressHttpPort);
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
    ...optionalSecrets,
    SWITCHYARD_SESSION_SECRET: cfg.sessionSecret,
    SWITCHYARD_STORE_URL: metricsStoreUrl(cfg),
  };
  const spec = {
    image,
    network: NETWORK_NAME,
    // On Docker Desktop, attaching the first bridge to a running overlay-only
    // container can break its published port. Include this in the fingerprint
    // even when Agent already attached it late, so those installs migrate too.
    ...(cfg.platform === "docker-desktop" ? { coreNetwork: `name=${CORE_NETWORK},alias=${CONTAINER_NAME}` } : {}),
    ...(extraHosts.length ? { extraHosts } : {}),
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
    ...(spec.coreNetwork ? ["--network", spec.coreNetwork] : []),
    ...extraHosts.map(host => `--add-host=${host}`),
    "-p",
    spec.publish,
    "-v",
    spec.socket,
    "-v",
    spec.data,
    ...(httpLogsMount ? ["--mount", httpLogsMount] : []),
    ...Object.entries(env).flatMap(([k, v]) => ["-e", k in runEnv ? k : `${k}=${v}`]),
    // Host facts for local backup schedules and model sizing. A machine moving time zones
    // or changing its available memory shouldn't force an otherwise unnecessary recreation.
    ...hostClock(),
    ...(cfg.platform === "docker-desktop" ? ["-e", `SWITCHYARD_COMPUTER_MEMORY=${totalmem()}`] : []),
    "-l",
    `${MANAGED_LABEL}=true`,
    "-l",
    `${HASH_LABEL}=${hash}`,
    image,
  ];
  return { image, bindHost, runArgs, runEnv, hash };
}

function hostClock(): string[] {
  try {
    const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
    return timeZone && Intl.DateTimeFormat("en", { timeZone }) ? ["-e", `TZ=${timeZone}`] : [];
  } catch {
    return [];
  }
}

export type EnsureResult = "unchanged" | "created" | "recreated";

/** Also used by Desktop's read-only startup check. Only a confirmed absence returns null. */
export async function inspectDesktopCoreNetwork(): Promise<string | null> {
  const result = await docker(["network", "inspect", CORE_NETWORK, "--format",
    `{{.Id}}|{{.Driver}}|{{.Scope}}|{{.Internal}}|{{.ConfigOnly}}|{{with .Labels}}{{index . "${MANAGED_LABEL}"}}{{if index . "com.docker.compose.project"}}-compose{{end}}{{end}}`,
  ], { timeout: 5_000 });
  if (result.code !== 0) {
    if (/\b(?:network switchyard-core not found|no such network: switchyard-core)$/i.test(result.stderr.trim())) return null;
    throw new UserError(`Docker could not inspect ${CORE_NETWORK}. Check your Docker context and permissions, then retry.`);
  }
  const id = /^([a-f0-9]{64})\|bridge\|local\|false\|false\|true$/.exec(result.stdout.trim())?.[1];
  if (!id) throw new UserError(`An incompatible ${CORE_NETWORK} already exists. Switchyard needs its own managed, non-internal local bridge. Check the Docker context and network ownership before retrying.`);
  return id;
}

async function ensureDesktopCoreNetwork(): Promise<string> {
  const existing = await inspectDesktopCoreNetwork();
  if (existing) return existing;
  const created = await docker(["network", "create", "--driver", "bridge", "--label", `${MANAGED_LABEL}=true`, CORE_NETWORK]);
  // Also validate the winner of a concurrent create before using its network.
  if (created.code === 0 || /already exists/i.test(created.stderr)) {
    const id = await inspectDesktopCoreNetwork();
    if (id) return id;
  }
  throw new UserError(`Docker could not create ${CORE_NETWORK}. Check Docker's network settings and permissions, then retry.`);
}

/** Proxy changes only refresh the running dashboard owned by Switchyard. */
async function runningDashboardId(): Promise<string | undefined> {
  const result = await docker([
    "container", "inspect", CONTAINER_NAME, "--format",
    `{{.Id}}|{{eq .State.Status "running"}}|{{with .Config.Labels}}{{index . "${MANAGED_LABEL}"}}{{end}}`,
  ], { timeout: 5_000 });
  if (result.code === 0) return /^([a-f0-9]{64})\|true\|true$/.exec(result.stdout.trim())?.[1];
}

export async function ensureSwitchyard(
  cfg: SwitchyardConfig,
  cliVersion: string,
  log: (msg: string) => void,
  options: { refreshRunningOnly?: boolean } = {},
): Promise<EnsureResult> {
  validateConfigPorts(cfg);
  validateConfigHttpLogs(cfg);
  const plan = renderContainer(cfg, cliVersion, cfg.platform === "docker-desktop" && await usingColima());
  const runningId = options.refreshRunningOnly ? await runningDashboardId() : undefined;
  if (options.refreshRunningOnly && !runningId) return "unchanged";

  const network = await docker(["network", "inspect", NETWORK_NAME, "--format", "{{.Id}}"]);
  if (network.code !== 0) {
    throw new UserError(
      `Network ${NETWORK_NAME} does not exist — the Dokploy install looks incomplete. Re-run \`switchyard up\`.`,
    );
  }

  const coreId = cfg.platform === "docker-desktop" ? await ensureDesktopCoreNetwork() : undefined;
  const desktopFields = coreId
    ? `{{with .Config.Labels}}{{index . "${MANAGED_LABEL}"}}{{end}}|{{ with index .NetworkSettings.Networks "${CORE_NETWORK}" }}{{ .NetworkID }}{{ end }}|`
    : "";
  const existing = await docker([
    "inspect",
    CONTAINER_NAME,
    "--format",
    `${desktopFields}{{ index .Config.Labels "${HASH_LABEL}" }}|{{ .State.Running }}|{{ with index .NetworkSettings.Networks "${NETWORK_NAME}" }}{{ .NetworkID }}{{ end }}`,
  ]);
  const exists = existing.code === 0;
  if (runningId && !exists) return "unchanged";
  if (coreId && exists && !existing.stdout.startsWith("true|")) {
    throw new UserError(`A container named ${CONTAINER_NAME} is not managed by Switchyard. Check the Docker context and container ownership before retrying.`);
  }
  // Leaving the Swarm deletes the network. A new one has the same name, but nobody reaches this container through it.
  const expected = `${coreId ? `true|${coreId}|` : ""}${plan.hash}|true|${network.stdout.trim()}`;
  if (exists && existing.stdout.trim() === expected) return "unchanged";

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

  if (exists) {
    await checkAgentBackup("start");
    // The pull can take minutes. Recheck ownership and state, then remove by
    // ID so a replacement that took the same name is never removed.
    if (runningId && await runningDashboardId() !== runningId) return "unchanged";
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
  /** The server is up, but the owner still needs to finish two-step sign-in. */
  needsOwner?: boolean;
}

const OWNER_SIGN_IN = "Two-step sign-in is on. Sign in to Switchyard as the owner to restore background access.";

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
      return { shallow: true, version, deep: !deepError, deepError, needsOwner: deepError === OWNER_SIGN_IN };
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
