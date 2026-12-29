import { randomUUID } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isIPv4 } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";

import { UserError } from "./errors.js";
import { parsePort } from "./util.js";

export type Platform = "linux" | "docker-desktop";

/**
 * Everything `switchyard up` decides or asks for, persisted so re-runs and
 * `switchyard config` converge on the same state. Contains the Dokploy admin
 * password — written 0600.
 */
export interface SwitchyardConfig {
  schemaVersion: 1;
  platform: Platform;
  /** Host port Dokploy is published on (adopted from an existing install). */
  dokployPort: number;
  /** Optional client endpoint, e.g. https://dokploy.example.test. */
  dokployUrl?: string;
  /** Host port the Switchyard container is published on. */
  dashboardPort: number;
  /** false = bind 127.0.0.1 (default; the dashboard has a login but no TLS). */
  expose: boolean;
  /** Force Secure session cookies behind TLS proxies that omit X-Forwarded-Proto. */
  assumeHttps: boolean;
  /** Skip the Traefik proxy (defaults true on Docker Desktop, false on Linux). */
  skipTraefik: boolean;
  /** Enable HTTP access logs when Traefik has been safely provisioned. */
  httpLogs: boolean;
  /** Provisioned Traefik log path; only the managed allowlist may be mounted. */
  httpLogsSource: string;
  /** Legacy file-bind identity; replacing the file requires recreating the bind. */
  httpLogsFileId: string;
  /**
   * Opt-in local ingress: run a demo Traefik on alternate host ports (Docker
   * Desktop, where skipTraefik is on). HTTP-only routing — NOT real TLS.
   * `switchyard local-ingress up/down` drives it; off by default.
   */
  localIngress: boolean;
  localIngressHttpPort: number;
  localIngressHttpsPort: number;
  adminName: string;
  adminEmail: string;
  adminPassword: string;
  /** Optional installer key for dashboard background work when Dokploy requires two-step sign-in. */
  dokployKey: string;
  /** Secret that signs the dashboard's session cookie (CSPRNG, seeded at install). */
  sessionSecret: string;
  /** Switchyard image repo (no tag). */
  image: string;
  /** Image tag; "" means "same as the CLI version". */
  imageTag: string;
  /** What the container uses to reach Dokploy (service DNS by default). */
  dokployUrlInContainer: string;
  /**
   * Host advertise/public IP, handed to the dashboard as SWITCHYARD_HOST_IP so
   * app deploys can mint an auto-URL with no manual DNS. Refreshed on every
   * Linux `up` unless hostIpSource is explicit. Empty is the Docker Desktop /
   * dev default, where Traefik isn't managed.
   */
  hostIp: string;
  /** Old configs had only an automatically cached hostIp; migrate them to auto. */
  hostIpSource: "auto" | "explicit";
  /** Optional HTTP proxy for the Agent's own containers. May contain credentials. */
  proxy: string;
  /** Provision the switchyard-metrics Postgres for observability persistence. */
  store: boolean;
  /** CSPRNG password for the metrics store (generated once; 0600 with the file). */
  storePassword: string;
}

// The Switchyard-owned metrics store: a dedicated Postgres provisioned on
// dokploy-network, reached from the dashboard container by service DNS.
export const STORE_SERVICE = "switchyard-metrics";
export const STORE_VOLUME = "switchyard-metrics";
/** The volume of Dokploy's database, and its name up to Dokploy 0.25. */
export const DATABASE_VOLUMES = ["dokploy-postgres", "dokploy-postgres-database"];
/** Dokploy's Swarm secrets. Its own security update for older installs called the last one that. */
export const DOKPLOY_SECRETS = ["dokploy_postgres_password", "dokploy_auth_secret", "dokploy-auth-secret"];
const STORE_USER = "switchyard";
const STORE_DB = "switchyard";
const STORE_PORT = 5432;

/**
 * The connection string handed to the dashboard as SWITCHYARD_STORE_URL. Empty
 * when the store is disabled or not yet provisioned — the dashboard treats an
 * empty value as "persistence off" (dev-mode behaviour).
 */
export function metricsStoreUrl(cfg: SwitchyardConfig): string {
  if (!cfg.store || !cfg.storePassword) return "";
  return `postgresql://${STORE_USER}:${encodeURIComponent(cfg.storePassword)}@${STORE_SERVICE}:${STORE_PORT}/${STORE_DB}`;
}

export function detectPlatform(): Platform {
  return process.platform === "linux" ? "linux" : "docker-desktop";
}

export function defaultConfig(platform: Platform = detectPlatform()): SwitchyardConfig {
  return {
    schemaVersion: 1,
    platform,
    dokployPort: 3000,
    dokployUrl: "",
    dashboardPort: 3001,
    expose: false,
    assumeHttps: false,
    skipTraefik: platform !== "linux",
    httpLogs: true,
    httpLogsSource: "",
    httpLogsFileId: "",
    localIngress: false,
    localIngressHttpPort: 8080,
    localIngressHttpsPort: 8443,
    adminName: "Admin",
    adminEmail: "",
    adminPassword: "",
    dokployKey: "",
    sessionSecret: "",
    image: "ghcr.io/sbdeals/switchyard",
    imageTag: "",
    dokployUrlInContainer: "http://dokploy:3000",
    hostIp: "",
    hostIpSource: "auto",
    proxy: "",
    store: true,
    storePassword: "",
  };
}

/** Keys the `config` command may read/write, with coercion type. */
export const CONFIG_KEY_TYPES = {
  dokployPort: "number",
  dokployUrl: "string",
  dashboardPort: "number",
  expose: "boolean",
  assumeHttps: "boolean",
  skipTraefik: "boolean",
  httpLogs: "boolean",
  localIngress: "boolean",
  localIngressHttpPort: "number",
  localIngressHttpsPort: "number",
  adminName: "string",
  adminEmail: "string",
  adminPassword: "string",
  dokployKey: "string",
  sessionSecret: "string",
  image: "string",
  imageTag: "string",
  dokployUrlInContainer: "string",
  hostIp: "string",
  hostIpSource: "string",
  proxy: "string",
  store: "boolean",
  storePassword: "string",
} as const satisfies Partial<Record<keyof SwitchyardConfig, "number" | "boolean" | "string">>;

export type ConfigKey = keyof typeof CONFIG_KEY_TYPES;

export const HTTP_LOGS_SOURCE = "/etc/dokploy/traefik/dynamic/switchyard-access/access.log";
export const LEGACY_HTTP_LOGS_SOURCE = "/etc/dokploy/traefik/dynamic/access.log";
export const HTTP_LOGS_CONTAINER_DIR = "/var/log/switchyard-traefik-access";
export const HTTP_LOGS_CONTAINER_PATH = `${HTTP_LOGS_CONTAINER_DIR}/access.log`;

/** Never allow a hand-edited config to turn the logs mount into arbitrary host access. */
export function validateConfigHttpLogs(config: SwitchyardConfig): void {
  if (typeof config.httpLogs !== "boolean") {
    throw new UserError("httpLogs must be true or false.");
  }
  if (!["", HTTP_LOGS_SOURCE, LEGACY_HTTP_LOGS_SOURCE].includes(config.httpLogsSource)) {
    throw new UserError("httpLogsSource must be a supported Traefik access log path provisioned by `switchyard up`.");
  }
  if (typeof config.httpLogsFileId !== "string" || (config.httpLogsFileId !== "" && (!/^\d+:\d+$/.test(config.httpLogsFileId) || config.httpLogsFileId.trim() !== config.httpLogsFileId))) {
    throw new UserError("httpLogsFileId must be a file identity provisioned by `switchyard up`.");
  }
}

/** Keys redacted in config list/set output unless --show-secrets is passed. */
export const SECRET_KEYS = new Set<ConfigKey>(["adminPassword", "dokployKey", "proxy", "sessionSecret", "storePassword"]);

export function coerceConfigValue(key: ConfigKey, raw: string): number | boolean | string {
  if (key === "dokployUrl") return normalizeDokployUrl(raw);
  if (key === "dokployKey" && /[\x00-\x20\x7f]/.test(raw)) {
    throw new UserError("dokployKey must be a single key without whitespace.");
  }
  if (key === "proxy" && raw) {
    const url = URL.canParse(raw) ? new URL(raw) : null;
    if (url?.protocol !== "http:" || url.pathname !== "/" || url.search || url.hash ||
        /^(?:localhost\.?$|\[::1\]$|127\.)/.test(url.hostname) || /[\r\n\0]/.test(raw)) {
      throw new UserError("Enter an HTTP proxy reachable from Docker, such as http://proxy.example.com:3128.");
    }
  }
  if (key === "hostIp" && raw !== "" && !isIPv4(raw)) {
    throw new UserError("hostIp must be an IPv4 address (or empty to resume automatic detection).");
  }
  if (key === "hostIpSource" && raw !== "auto" && raw !== "explicit") {
    throw new UserError("hostIpSource must be auto or explicit.");
  }
  const kind = CONFIG_KEY_TYPES[key];
  if (kind === "number") {
    try {
      return parsePort(raw);
    } catch {
      throw new UserError(`${key} must be an integer between 1 and 65535.`);
    }
  }
  if (kind === "boolean") {
    if (raw === "true" || raw === "1") return true;
    if (raw === "false" || raw === "0") return false;
    throw new UserError(`${key} must be true or false.`);
  }
  return raw;
}

export function normalizeDokployUrl(raw: string): string {
  if (raw === "") return "";
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) {
      throw new Error("invalid endpoint");
    }
    const loopback = ["localhost", "localhost.", "[::1]"].includes(url.hostname) ||
      (isIPv4(url.hostname) && url.hostname.startsWith("127."));
    if (url.protocol === "http:" && !loopback) throw new Error("unencrypted remote endpoint");
    return url.toString().replace(/\/+$/, "");
  } catch {
    // Never echo the value: a malformed URL may contain credentials.
    throw new UserError("dokployUrl must be an HTTP(S) URL without embedded credentials, a query, or a fragment. Remote endpoints require HTTPS. HTTP is supported on loopback.");
  }
}

export function dokployBaseUrl(config: SwitchyardConfig): string {
  return config.dokployUrl ? normalizeDokployUrl(config.dokployUrl) : `http://localhost:${config.dokployPort}`;
}

/** Host setup talks directly to the local Dokploy service over HTTP. */
export function isLocalDokployEndpoint(config: Pick<SwitchyardConfig, "dokployUrl" | "dokployPort">): boolean {
  if (!config.dokployUrl) return true;
  const url = new URL(normalizeDokployUrl(config.dokployUrl));
  return url.protocol === "http:" && ["localhost", "localhost.", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    Number(url.port || 80) === config.dokployPort && url.pathname === "/";
}

/** Check persisted ports and in-memory configs before any Docker operations. */
export function validateConfigPorts(config: SwitchyardConfig): void {
  for (const key of Object.keys(CONFIG_KEY_TYPES) as ConfigKey[]) {
    if (CONFIG_KEY_TYPES[key] !== "number") continue;
    const value = config[key];
    if (typeof value !== "number") {
      throw new UserError(`${key} must be an integer between 1 and 65535.`);
    }
    coerceConfigValue(key, String(value));
  }
}

/**
 * Well-known per-OS locations; Linux root owns the host config and ordinary
 * users own independent XDG client configs. SWITCHYARD_CONFIG overrides both.
 */
export function configPathFor(
  platform: NodeJS.Platform,
  uid: number | undefined,
  home: string,
  env: NodeJS.ProcessEnv,
): string {
  const override = env.SWITCHYARD_CONFIG;
  if (override) return override;
  switch (platform) {
    case "win32": {
      const appData = env.APPDATA;
      return appData
        ? win32.join(appData, "switchyard", "config.json")
        : win32.join(home, ".switchyard", "config.json");
    }
    case "darwin":
      return posix.join(home, "Library", "Application Support", "switchyard", "config.json");
    case "linux":
      if (uid === 0) return "/etc/switchyard/config.json";
      // XDG paths must be absolute; ignore an invalid relative override.
      return posix.join(env.XDG_CONFIG_HOME && posix.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : posix.join(home, ".config"), "switchyard", "config.json");
    default:
      return "/etc/switchyard/config.json";
  }
}

export function configPath(): string {
  return configPathFor(process.platform, process.getuid?.(), homedir(), process.env);
}

/** Host lifecycle commands retain the existing installation config. */
export function hostConfigPath(): string {
  return configPathFor(process.platform, 0, homedir(), process.env);
}

function isSystemConfig(path: string): boolean {
  const target = resolve(path);
  return target === "/etc/switchyard" || target.startsWith("/etc/switchyard/");
}

export function assertHostConfigWritable(path: string): void {
  if (process.platform === "linux" && process.getuid?.() !== 0 && isSystemConfig(path)) {
    throw new UserError("Run with sudo: needs to write /etc/switchyard. Your per-user client config is separate; root credentials are never copied automatically.");
  }
}

export function isUserConfig(path: string): boolean {
  if (process.platform !== "linux" || process.getuid?.() === 0) return false;
  const userPath = configPathFor(process.platform, process.getuid?.(), homedir(), {
    ...process.env, SWITCHYARD_CONFIG: undefined,
  });
  if (resolve(path) === resolve(userPath)) return true;
  if (basename(path) !== basename(userPath)) return false;
  // Atomic saves replace the leaf. Two paths with the same leaf in the same
  // directory always update the user config, even through a directory alias.
  try {
    return realpathSync(dirname(path)) === realpathSync(dirname(userPath));
  } catch {
    return false;
  }
}

export interface LoadedConfig {
  config: SwitchyardConfig;
  path: string;
  existed: boolean;
}

/** Lifecycle commands manage the local installation, including its credentials. */
export function loadHostConfig(): LoadedConfig {
  const loaded = loadConfig(hostConfigPath());
  assertLocalDokployEndpoint(loaded.config);
  return loaded;
}

export function assertLocalDokployEndpoint(config: SwitchyardConfig): void {
  if (!isLocalDokployEndpoint(config)) {
    throw new UserError("This config selects a different Dokploy client endpoint. Use a separate host config without dokployUrl to manage the local installation.");
  }
}

/** Some commands load the config twice, but one warning is enough. */
const ignoredHostIps = new Set<string>();

export function loadConfig(path = configPath()): LoadedConfig {
  let contents: string;
  try {
    contents = readFileSync(path, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { config: defaultConfig(), path, existed: false };
    throw new UserError(
      `Cannot read the config file ${path} (${code ?? "error"}).\n` +
        (isSystemConfig(path)
          ? "Run with sudo: needs to read /etc/switchyard. For client commands, configure dokployUrl, adminEmail and adminPassword in your own config with `switchyard config set <key> <value> --no-restart`."
          : "Check the file permissions, or point SWITCHYARD_CONFIG at a config you own."),
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    throw new UserError(
      `Config file ${path} is not valid JSON.\n` +
        `Fix it or delete it and re-run \`switchyard up\`.`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UserError(`Config file ${path} must contain a JSON object.`);
  }
  // Overlay onto defaults so configs written by older CLIs gain new keys.
  const config = { ...defaultConfig(), ...(parsed as Partial<SwitchyardConfig>), schemaVersion: 1 as const };
  try {
    validateConfigPorts(config);
    if (typeof config.dokployKey !== "string" || typeof config.proxy !== "string") {
      throw new UserError("dokployKey and proxy must be strings.");
    }
    coerceConfigValue("dokployKey", config.dokployKey);
    coerceConfigValue("proxy", config.proxy);
    if (typeof config.dokployUrl !== "string") throw new UserError("dokployUrl must be a string.");
    config.dokployUrl = normalizeDokployUrl(config.dokployUrl);
    validateConfigHttpLogs(config);
    if (typeof config.hostIp !== "string" || typeof config.hostIpSource !== "string") {
      throw new UserError("hostIp and hostIpSource must be strings.");
    }
    if (config.hostIp && !isIPv4(config.hostIp)) {
      // Up to 0.2.0, this could also be a host name or an IPv6 address.
      if (!ignoredHostIps.has(config.hostIp)) {
        console.error(`The stored server address ${JSON.stringify(config.hostIp)} isn't an IPv4 address, so it's ignored. \`switchyard up\` looks for the address itself, or you can set it with \`switchyard config set hostIp <address>\`.`);
      }
      ignoredHostIps.add(config.hostIp);
      config.hostIp = "";
      config.hostIpSource = "auto";
    }
    coerceConfigValue("hostIpSource", config.hostIpSource);
  } catch (e) {
    throw new UserError(`Invalid config file ${path}: ${e instanceof Error ? e.message : e}`);
  }
  return { config, path, existed: true };
}

export function saveConfig(config: SwitchyardConfig, path = configPath()): void {
  try {
    writePrivateFile(path, JSON.stringify(config, null, 2) + "\n");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "error";
    throw new UserError(
      `Cannot write the config file ${path} (${code}).\n` +
        (isSystemConfig(path)
          ? "Run with sudo: needs to write /etc/switchyard."
          : "Check the directory permissions, or point SWITCHYARD_CONFIG at a writable path."),
    );
  }
}

/** Atomically replace a config file that can contain credentials. */
export function writePrivateFile(path: string, contents: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = join(dir, `.${basename(path)}.${randomUUID()}.tmp`);
  const fd = openSync(tempPath, "wx", 0o600);
  try {
    try {
      try {
        fchmodSync(fd, 0o600);
      } catch (e) {
        // Windows uses ACLs; POSIX mode enforcement remains best-effort there.
        if (process.platform !== "win32") throw e;
      }
      writeFileSync(fd, contents, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tempPath, path);
  } finally {
    rmSync(tempPath, { force: true });
  }
}
