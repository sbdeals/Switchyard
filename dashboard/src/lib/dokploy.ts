/**
 * Server-only client for the Dokploy API.
 *
 * Auth model: the dashboard is a backend-for-frontend with a PER-USER login.
 * Each user signs in with their OWN Dokploy account (`/login`); we hold their
 * Dokploy session cookie inside a sealed Switchyard session cookie and use it
 * for every request THAT user makes (`request()` -> `userCookie()`, read from
 * next/headers). The raw Dokploy cookie never reaches the browser. On a Dokploy
 * 401 we clear the Switchyard session and send the user back to /login. Logout
 * also revokes that user's Dokploy session so other sealed copies stop working.
 *
 * The env admin credentials (`DOKPLOY_EMAIL`/`DOKPLOY_PASSWORD`) serve the
 * system self-probe, the background collector and a fixed, read-only check
 * of detached project inventory. They never replace a user's session.
 *
 * Dokploy models a database as a service nested under project -> environment.
 * `project.all` returns the tree but trims nested service objects down to their
 * IDs, so we enrich each database via `<engine>.one`.
 */
import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { cookies, headers } from "next/headers";
import { redirect, unstable_rethrow } from "next/navigation";

import { normalizeDeploymentMetadata, type DeploymentMetadata } from "./deployment-metadata";
import { SESSION_COOKIE, openSession, sessionFromRequest } from "./session";
import { REPLAY_SERVICE_LIMIT } from "./replay/types";
import type { ReplayIdentity } from "./store";
import { randomServiceName } from "./names";
import { buildDeployOptionsPayload, getDeployOptionsState, type DeployOptionsRequest } from "./deploy-options";
import { environmentAppPort, parseAppPort, resolveAppPort } from "./app-port";
import { managedAppPort, withManagedAppPort, withoutManagedAppPort } from "./app-port-env";
import { isHostIpv4, parseAutoDomainHost, replaceAutoDomainIp } from "./auto-domains";
import { isAutomaticBuilder, type BuilderSelection } from "./builder-selection";
import { readBuilderSelection } from "./builder-selection-store";
import { rewriteDataBindsToVolumes } from "./template-volumes";
import { isGitSource, parseDeployTriggers, type DeployTriggerKind } from "./deploy-triggers";
import { hasPublicLetsEncryptEmail } from "./domain-https";
import { sortEnvironments } from "./project-settings";
import type { ComposeVolumesResult } from "./compose-volumes";
import type { ServiceIntegrationHint } from "./service-integration-hints";
import { variableValues, type SharedScope, type SharedVariables, type SharedVariableKeys } from "./shared-variables";
import { readReferenceEnvironment, ReferenceVariableError } from "./reference-environment";
import { mergeEditorSource } from "./ai-service-key";
import { exclusive } from "./metadata-file";
import { rememberFilledInVariables } from "./deployment-log-secrets";
import { canAdministerWorkspace, canEditWorkspace } from "./workspace-access";
import { containsSwitchyardCredential } from "./credential-pattern";
import { publicRequest } from "./platform/network";
import { storedLogSecrets } from "./log-secret-policy";
import { secretFragments, variableSecrets, composeSecrets } from "./context-graph/secret-fragments";
import { CONTEXT_ID, MAX_CONTEXT_SERVICES, type ContextDetail } from "./context-graph/project";
import { prepareReferenceDeployment, prepareReferenceEnvironment } from "./reference-variables-server";
import { readPendingChanges, withPendingChangeTracking } from "./pending-changes-server";
import { hasDeploySetting, PendingChangesError, type PendingChanges } from "./pending-changes";
import { formatBackupError, validateS3Endpoint } from "./backup-errors";
import { ENGINES, type Engine, newVersionDidNotStart } from "./engines";
import { parseImageReference } from "./image-ref";
import { redactErrorMessage } from "./error-redaction";
import {
  newestDeployment,
  normalizeDeploymentCommit,
  type DeploymentCommit,
  type DeploymentCommitFields,
  type DeploymentSource,
} from "./deployment-commit";
import {
  deriveComposeRuntime,
  deriveSwarmRuntime,
  findPortOwner,
  imageAfterUpdate,
  listRuntimeStates,
  readImageExposedPorts,
  readLocalImagePorts,
  scaleService,
  type ServiceRuntime,
} from "./docker";

export type { RuntimeHealth, ServiceRuntime } from "./docker";
export { inferEdges, type ServiceEdge } from "./service-references";

const BASE = process.env.DOKPLOY_URL ?? "http://localhost:3000";
// Origin header for better-auth's CSRF check. Which origins Dokploy trusts
// changed across versions: older builds accept only host-facing origins
// (http://localhost:3000) while current builds accept the origin matching the
// URL the request actually hits (http://dokploy:3000 over service DNS) and
// 403 INVALID_ORIGIN on anything else — verified live on Docker Desktop.
// Probe the candidates on auth calls and remember the first one accepted.
// DOKPLOY_AUTH_ORIGIN pins it explicitly for proxied setups.
const ORIGIN_CANDIDATES = [
  ...(process.env.DOKPLOY_AUTH_ORIGIN ? [process.env.DOKPLOY_AUTH_ORIGIN] : []),
  BASE,
  ...(process.env.DOKPLOY_ORIGIN ? [process.env.DOKPLOY_ORIGIN] : []),
].filter((origin, i, all) => all.indexOf(origin) === i);
let workingOrigin = ORIGIN_CANDIDATES[0];
/** Candidates to try, current winner first. */
const originCandidates = () => [
  workingOrigin,
  ...ORIGIN_CANDIDATES.filter((o) => o !== workingOrigin),
];
const isInvalidOrigin = async (res: Response) =>
  res.status === 403 && /INVALID_ORIGIN/i.test(await res.clone().text());
const EMAIL = process.env.DOKPLOY_EMAIL ?? "";
const PASSWORD = process.env.DOKPLOY_PASSWORD ?? "";

// Ceiling for a single Dokploy API request. These calls enqueue async work and
// return quickly, so a generous bound never trips normal use but stops an
// unresponsive backend from hanging the caller forever. Override via env.
const DOKPLOY_TIMEOUT_MS = Number(process.env.DOKPLOY_TIMEOUT_MS) || 30_000;
// Except for these two: Dokploy downloads the image, waits up to 45 seconds for
// the database to start, and only then says why it doesn't.
const STARTS_DATABASE = /^(postgres|mysql|mariadb|mongo|redis)\.(deploy|saveExternalPort)$/;
const DATABASE_TIMEOUT_MS = Math.max(DOKPLOY_TIMEOUT_MS, 90_000);

// Host-facing base for URLs that leave the server: Dokploy's own deploy
// webhook (`/api/deploy/<token>`) and links opened in the user's browser. The
// BFF reaches Dokploy over service DNS (DOKPLOY_URL), which neither a Git
// host nor a browser can resolve, so prefer the host-facing origin
// (DOKPLOY_ORIGIN, set by the CLI/desktop installers). Even so, if Dokploy
// sits behind a public domain the user must swap this host — surfaced as a
// note in the Deploys tab. Trailing slashes trimmed so URL joins stay clean.
const HOST_ORIGIN = (process.env.DOKPLOY_ORIGIN ?? BASE).replace(/\/+$/, "");

export { ENGINES, type Engine };

/** Dokploy hasn't answered in time. It may still be working on it. */
const timedOut = (error: unknown): error is Error =>
  error instanceof Error && error.cause instanceof Error && error.cause.name === "TimeoutError";

/** The id query/body key each engine uses, e.g. postgres -> postgresId. */
const idKey = (engine: Engine) => `${engine}Id` as const;

/** A deployable unit's lifecycle status (shared by all service kinds). */
export type ServiceStatus = "idle" | "running" | "done" | "error";
export type DatabaseStatus = ServiceStatus;

export type ServiceKind = "database" | "application" | "compose";

/** Fields common to every service kind — what the canvas/grid/drawer render. */
export interface ServiceBase {
  kind: ServiceKind;
  id: string;
  name: string;
  description: string | null;
  appName: string;
  /** External deployment server; the local Docker socket cannot observe it.
   *  null is Dokploy’s local server; undefined means an older unknown response. */
  serverId?: string | null;
  status: ServiceStatus;
  /** Client-only optimistic lifecycle state; never sent to Dokploy. */
  pendingAction?: "deploy" | "redeploy" | "stop" | "start" | "restart" | "rollback" | "delete";
  projectId: string;
  projectName: string;
  environmentId: string;
  environmentName: string;
  dockerImage: string | null;
  /** Raw env block on the server; redacted to null in workspace page props. */
  env: string | null;
  /** Server-derived onboarding milestone; contains no variable names or values. */
  hasVariables?: boolean;
  /** Recognized integration families and safe key hints, never environment values. */
  integrationHints?: ServiceIntegrationHint[];
  /** Hash-derived summary only; configuration values stay on the server. */
  pendingChanges?: PendingChanges;
  createdAt: string | null;
  // Dokploy v0.30.10 stores integer strings: CPU nanocpus and memory bytes.
  cpuLimit: string | null;
  memoryLimit: string | null;
  replicas: number | null;
  /** Mount kinds from the detail response; undefined when not returned. */
  mounts?: { type: MountType }[];
  /** Safe deletion metadata computed before environment values are redacted. */
  environmentVariableCount?: number;
  /**
   * Engine truth: what is actually running for this service right now.
   * `status` above is only the last DEPLOY result — after a Docker Desktop VM
   * reset it still reads "done" (Running) with zero containers on the engine.
   * Undefined when the Docker socket wasn't reachable at load time.
   */
  runtime?: ServiceRuntime;
  /** Server time of this Docker snapshot. A partial poll may leave it unchanged. */
  runtimeObservedAt?: number;
}

export interface Database extends ServiceBase {
  kind: "database";
  engine: Engine;
  cpuReservation: string | null;
  memoryReservation: string | null;
  databaseName: string | null;
  databaseUser: string | null;
  /** Always null in workspace data; fetched explicitly by the Connect action. */
  databasePassword: string | null;
  externalPort: number | null;
  /** Host-facing address, when known, for this database's server. */
  externalHost?: string | null;
  command: string | null;
  deployments?: AppDeployment[];
}

export type AppSource = "github" | "gitlab" | "bitbucket" | "gitea" | "azure-devops" | "git" | "docker" | "drop";

/** Build strategies Dokploy supports (the `buildType` pgEnum). */
export const BUILD_TYPES = [
  "nixpacks",
  "dockerfile",
  "railpack",
  "static",
  "heroku_buildpacks",
  "paketo_buildpacks",
] as const;
export type BuildType = (typeof BUILD_TYPES)[number];

/** Dokploy's certificate strategy for a domain (schema enum in shared.ts). */
export type CertificateType = "none" | "letsencrypt" | "custom";

export interface AppDomain {
  /** Older Dokploy versions omit this flag for active routes. */
  enabled?: boolean;
  /** External HTTP listener for this machine's .localhost routes. Zero means off. */
  localHttpPort?: number;
  /** A presentation hint for a dashboard opened over loopback. */
  preferLocalHttp?: boolean;
  uniqueConfigKey?: number;
  customEntrypoint?: string | null;
  domainId: string;
  host: string;
  https: boolean;
  port: number | null;
  path: string | null;
  certificateType: CertificateType;
  /** For compose domains: the compose service the domain routes to. Null for apps. */
  serviceName: string | null;
}

export interface AppDeployment {
  metadata?: DeploymentMetadata;
  deploymentId: string;
  status: string;
  title: string;
  createdAt: string;
  commit: DeploymentCommit | null;
  /** Dokploy timestamps are nullable; older deployments may not have timings. */
  description: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  /**
   * Non-null when this deployment produced a restorable image snapshot
   * (Dokploy only records these when the app deploys to a registry). Feeds
   * the Deploys-tab rollback control; see `rollbackToDeployment`.
   */
  rollbackId: string | null;
}

/**
 * Docker Swarm HealthConfig, verified against Dokploy's `healthCheckSwarm`
 * column (`.strict()` zod, nullable). Interval/Timeout/StartPeriod are in
 * **nanoseconds** (Docker's int64 duration); Retries is a plain count. `Test`
 * is Docker's health-check array, e.g. ["CMD-SHELL", "curl -f http://.../ok"].
 */
export interface HealthCheckSwarm {
  Test?: string[];
  Interval?: number;
  Timeout?: number;
  StartPeriod?: number;
  Retries?: number;
}

export type RestartCondition = "none" | "on-failure" | "any";

/**
 * Docker Swarm RestartPolicy, verified against Dokploy's `restartPolicySwarm`
 * column (`.strict()` zod, nullable). Delay/Window are in **nanoseconds**;
 * MaxAttempts is a plain count; Condition is one of none|on-failure|any.
 */
export interface RestartPolicySwarm {
  Condition?: RestartCondition;
  Delay?: number;
  MaxAttempts?: number;
  Window?: number;
}

/** A path-rewrite rule applied at the proxy (Dokploy `redirects`). */
export interface AppRedirect {
  redirectId: string;
  regex: string;
  replacement: string;
  permanent: boolean;
}

/** A published port mapping, publishedPort -> targetPort (Dokploy `ports`). */
export interface AppPort {
  portId: string;
  publishedPort: number;
  targetPort: number;
  protocol: "tcp" | "udp";
  publishMode: "host" | "ingress";
}

/**
 * An HTTP basic-auth credential guarding the app (Dokploy `security`). We
 * surface only the username — the stored password is a secret we never echo.
 */
export interface AppSecurity {
  securityId: string;
  username: string;
}

export interface Application extends ServiceBase {
  kind: "application";
  sourceType: AppSource | null;
  buildType: BuildType | null;
  /** Dashboard provenance; absent legacy settings are conservatively chosen. */
  builderSelection?: BuilderSelection;
  /** Source repo/image reference for display (git URL or owner/repo). */
  repository: string | null;
  // Build configuration (used to prefill the Build settings tab).
  dockerfile: string | null;
  dockerContextPath: string | null;
  dockerBuildStage: string | null;
  /** Custom start/run command appended to the container's entrypoint. */
  command: string | null;
  /** Registry details for docker-image apps. The stored password stays server-side. */
  registryUrl: string | null;
  registryUsername: string | null;
  hasRegistryPassword: boolean;
  domains: AppDomain[];
  /** Safe numeric default for a new URL; raw environment values stay redacted. */
  suggestedDomainPort?: number;
  redirects: AppRedirect[];
  ports: AppPort[];
  security: AppSecurity[];
  deployments: AppDeployment[];
  // Docker Swarm soft resource reservations (Docker-format strings, like the limits).
  cpuReservation: string | null;
  memoryReservation: string | null;
  // Swarm deploy config (applied on next deploy). null = unset.
  healthCheckSwarm: HealthCheckSwarm | null;
  restartPolicySwarm: RestartPolicySwarm | null;
  // --- push-to-deploy config (custom-git source); see setAppGitSource ---------
  /** When true, hitting the deploy webhook redeploys the app. */
  autoDeploy: boolean;
  triggerType: "push" | "tag" | null;
  /** Persistent: every build skips its cache until disabled. */
  cleanCache: boolean;
  /** Branch the webhook must match to trigger a deploy (customGitBranch). */
  branch: string | null;
  /** Folder within the repo or upload that Dokploy builds from. */
  buildPath: string | null;
  /** Raw clone URL for a custom-git source (customGitUrl), else null. */
  gitUrl: string | null;
  /** Sub-paths that gate a webhook deploy; empty means "any change". */
  watchPaths: string[];
  /**
   * Dokploy's own per-app deploy webhook to wire into a Git host, or null if
   * the app has no refresh token. This is a Dokploy route, not a Switchyard
   * one, so it is reachable independently of any dashboard auth.
   */
  webhookUrl: string | null;
  /** Whether a webhook can be revealed on demand (safe workspace metadata). */
  hasWebhook?: boolean;
}

export interface ComposeService extends ServiceBase {
  kind: "compose";
  sourceType: AppSource | "raw" | null;
  autoDeploy: boolean;
  watchPaths: string[];
  triggerType: "push" | "tag" | null;
  composeFile: string | null;
  composeType: string | null;
  /** Safe metadata computed on the server before composeFile is redacted. */
  serviceNames?: string[];
  publishedPorts?: { port: number; protocol: "tcp" | "udp" }[];
  hasPostgres?: boolean;
  declaredVolumes?: ComposeVolumesResult;
  /** Public domains routed to the stack's services (Dokploy `domains`). */
  domains: AppDomain[];
  /** Deploy history for the stack (Dokploy `deployments`). */
  deployments: AppDeployment[];
}

/** Any deployable service rendered in the dashboard. */
export type Service = Database | Application | ComposeService;

export interface EnvironmentNode {
  environmentId: string;
  name: string;
  /** Dokploy creates it with the project and doesn't delete it on its own. */
  isDefault?: boolean;
}
export interface ProjectNode {
  projectId: string;
  name: string;
  environments: EnvironmentNode[];
  volumeSizeBytes?: number | null;
}

// --- session handling -------------------------------------------------------

/**
 * Sign into Dokploy and return the session cookie as a "name=value; ..." string
 * (attributes like Path/HttpOnly stripped). Shared by the per-user login flow
 * (src/app/login/actions.ts) and the admin system probe below.
 */
/** better-auth POST that walks the origin candidates on INVALID_ORIGIN. */
async function authFetch(
  path: string,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<Response> {
  let res: Response | null = null;
  for (const origin of originCandidates()) {
    res = await fetch(`${BASE}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin, ...extraHeaders },
      body: JSON.stringify(payload),
      redirect: "error",
      cache: "no-store",
      signal: signal ?? AbortSignal.timeout(DOKPLOY_TIMEOUT_MS),
    });
    if (await isInvalidOrigin(res)) continue;
    workingOrigin = origin;
    break;
  }
  if (res && await isInvalidOrigin(res)) throw new Error("Dokploy rejected the request origin.");
  // Non-null: ORIGIN_CANDIDATES always contains at least BASE.
  return res!;
}

export async function signInToDokploy(email: string, password: string, signal?: AbortSignal): Promise<string> {
  let res = await authFetch("/api/auth/sign-in/email", { email, password }, {}, signal);
  // A heartbeat has a shorter deadline and will retry on its next poll.
  if (res.status === 429 && !signal) {
    // Allow one extra second for Dokploy's rate-limit window to expire.
    // Bound the entire wait, even for an invalid or overflowing header.
    const header = res.headers.get("x-retry-after")?.trim();
    const seconds = header ? Number(header) : NaN;
    const delay = Number.isFinite(seconds) ? Math.min(30, Math.max(1, Math.ceil(seconds) + 1)) : 11;
    await new Promise((resolve) => setTimeout(resolve, delay * 1000));
    res = await authFetch("/api/auth/sign-in/email", { email, password });
  }
  if (!res.ok) {
    throw new Error(`Dokploy sign-in failed (${res.status}).`);
  }
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) throw new Error("Dokploy sign-in returned no session cookie");
  // Keep just the cookie name=value pairs (drop attributes like Path/HttpOnly).
  const cookies = setCookie.split(/,(?=[^;]+=[^;]+)/).map((c) => c.split(";")[0].trim());
  if (cookies.some((c) => /^[^=]*two_factor=./.test(c))) throw new TwoFactorError();
  return cookies.join("; ");
}

/** The password was right, but Dokploy also wants a code. */
export class TwoFactorError extends Error {
  constructor() {
    super("This account uses two-factor sign-in in Dokploy, which Switchyard doesn't support yet. Turn it off in Dokploy under Profile, or use another account.");
  }
}

/** Best-effort caller: one short deadline covers all better-auth origin retries. */
export async function signOutOfDokploy(dokployCookie: string): Promise<void> {
  try {
    const res = await authFetch("/api/auth/sign-out", {}, { Cookie: dokployCookie }, AbortSignal.timeout(3_000));
    // Never include the response body: it may contain session credentials.
    if (!res.ok) throw new Error(`Dokploy sign-out failed (${res.status}).`);
  } finally {
    clearSessionAppNames(dokployCookie);
  }
}

/**
 * Register a Dokploy account (better-auth sign-up) — the same call the CLI's
 * terminal-guided registration makes (cli/src/core/dokploy-api.ts). On a fresh
 * install the first sign-up becomes the admin; Dokploy rejects the call once
 * registration is closed.
 */
export async function signUpToDokploy(
  name: string,
  email: string,
  password: string
): Promise<void> {
  const res = await authFetch("/api/auth/sign-up/email", { name, email, password });
  if (!res.ok) {
    throw new Error(`Dokploy sign-up failed (${res.status}).`);
  }
}

/**
 * The CURRENT user's Dokploy cookie, read from the sealed Switchyard session.
 * The proxy blocks anonymous requests up front, so reaching here without a
 * valid session means the cookie is forged/expired -> send them to /login.
 * `redirect()` throws NEXT_REDIRECT (never returns), so the return type holds.
 */
// Opt-in only from the background collector; never inferred from missing cookies.
const systemSession = new AsyncLocalStorage<string>();
type VerifiedSession = Awaited<ReturnType<typeof verifySessionForRequest>>;
const requestSession = new AsyncLocalStorage<VerifiedSession>();

/** Keep nested RPCs on the exact credentials that authorized the API request.
 * The framework cookie store can choose a different duplicate cookie. */
export function withVerifiedSession<T>(principal: VerifiedSession, run: () => Promise<T>): Promise<T> {
  return requestSession.run(principal, run);
}

function preserveRequestDenial(error: unknown) {
  if (requestSession.getStore() && error && typeof error === "object" && "status" in error &&
      (error.status === 401 || error.status === 403)) {
    throw Object.assign(new Error("Access denied."), { status: error.status });
  }
}

async function userCookie(): Promise<string> {
  const verified = requestSession.getStore();
  if (verified) return verified.session.dokployCookie;
  const system = systemSession.getStore();
  if (system) return system;
  const store = await cookies();
  const session = openSession(store.get(SESSION_COOKIE)?.value);
  if (!session) redirect("/login");
  return session.dokployCookie;
}

type ReqInit = { method?: "GET" | "POST"; body?: unknown; signal?: AbortSignal; sourceZip?: Buffer };

/**
 * User-serving Dokploy request. Threads the per-user cookie via next/headers so
 * the call signature stays `request(path, init)` for every existing caller. On
 * a Dokploy 401 the user's session has expired -> redirect through the session
 * clearing route (we do NOT silently fall back to the admin session).
 *
 * Exported so the assistant tools (`lib/agent/`) can reach Dokploy procedures
 * this file does not yet wrap without duplicating the per-user auth
 * logic. Prefer the typed helpers where they exist.
 */
export async function request<T>(path: string, init: ReqInit = {}): Promise<T> {
  const variables = /^(application|compose|postgres|mysql|mariadb|mongo|redis)\.(saveEnvironment|deploy|redeploy)$/.exec(
    path === "application.dropDeployment" ? "application.deploy" : path,
  );
  if (variables && init.method === "POST") {
    const type = variables[1] as MountServiceType;
    const body = init.body as Record<string, unknown> | undefined;
    const id = body?.[`${type}Id`];
    if (typeof id !== "string" || !id.trim()) throw new Error("Invalid service.");
    let secrets: string[] | undefined;
    try {
      if (variables[2] === "saveEnvironment") {
        const text = body?.env;
        if (typeof text !== "string") throw new ReferenceVariableError("Variables must be text.");
        return await withVariablesLock(id, async () => {
          const env = await prepareReferenceEnvironment(requestDokploy, type, id, text);
          return trackServiceMutation(type, id, () => requestDokploy<T>(path, { ...init, body: { ...body, env } }));
        });
      }
      // It reads the variables, fills in the links and saves them. Nobody else may save in between.
      secrets = await withVariablesLock(id, () => prepareReferenceDeployment(requestDokploy, type, id));
      return await requestDokploy<T>(path, init);
    } catch (error) {
      unstable_rethrow(error);
      preserveRequestDenial(error);
      if (error instanceof ReferenceVariableError || error instanceof PendingChangesError) throw error;
      if (secrets) throw new Error(deployErrorMessage(error, secrets), timedOut(error) ? { cause: error.cause } : undefined);
      // Saved and generated env values can appear in upstream error bodies.
      throw new Error(variables[2] === "saveEnvironment"
        ? "Could not save environment variables. Check your session and service access."
        : DEPLOY_ERROR);
    }
  }
  // Observe a baseline before saving settings, including callers outside the
  // drawer. Metadata and deploy-trigger preferences take effect immediately.
  if (init.method === "POST" && init.body && typeof init.body === "object") {
    const body = init.body as Record<string, unknown>;
    const mutation = /^(application|compose|postgres|mysql|mariadb|mongo|redis)\.(update|saveBuildType|save(?:Docker|Git|Github|Gitlab|Bitbucket|Gitea)Provider)$/.exec(path);
    if (mutation && (mutation[2] !== "update" || hasDeploySetting(body))) {
      const type = mutation[1] as MountServiceType;
      const id = body[`${type}Id`];
      if (typeof id !== "string" || !id.trim()) throw new Error("Invalid service.");
      return trackServiceMutation(type, id, () => requestDokploy<T>(path, init));
    }
    if (/^(domain|port)\.create$/.test(path)) {
      const type = typeof body.composeId === "string" ? "compose" : "application";
      const id = body[`${type}Id`];
      if (typeof id === "string" && id.trim()) {
        return trackServiceMutation(type, id, () => requestDokploy<T>(path, init));
      }
    }
  }
  if (!/^(destination|backup)\./.test(path)) return requestDokploy<T>(path, init);
  const input = init.body && typeof init.body === "object" ? init.body : {};
  if (/^destination\.(testConnection|create|update)(?:\?|$)/.test(path)) {
    const error = validateS3Endpoint("endpoint" in input ? input.endpoint : undefined);
    if (error) throw new Error(error);
  }
  return withBackupErrors(() => requestDokploy<T>(path, init), input);
}

const NOT_ALLOWED = "Your Dokploy account isn't allowed to do this. An owner or admin of the organization can change that.";
const DEPLOY_ERROR = "Could not deploy the service. Check your session, service access and deployment variables.";

/** Dokploy keeps no log of a database's deployment, so pass its reason on. */
function deployErrorMessage(error: unknown, secrets: string[]): string {
  let reason = error instanceof Error ? error.message : "";
  try {
    const { message } = JSON.parse(reason.slice(reason.indexOf("{")));
    if (message) reason = `Could not deploy the service. Dokploy says: ${message}`;
  } catch { /* No answer from Dokploy itself, for example a timeout. */ }
  return redactErrorMessage(reason, DEPLOY_ERROR, secrets).slice(0, 1000);
}

function trackServiceMutation<T>(type: MountServiceType, id: string, mutate: () => Promise<T>): Promise<T> {
  // Dokploy records no deployments for databases, so a count could never clear.
  if (type !== "application" && type !== "compose") return mutate();
  return withPendingChangeTracking(type, id, () => requestDokploy<Record<string, unknown>>(
    `${type}.one?${type}Id=${encodeURIComponent(id)}`,
  ), mutate);
}

async function workspacePendingChanges(
  type: MountServiceType, id: string, detail: Record<string, unknown>, observedAt: number,
): Promise<PendingChanges | undefined> {
  // The background metrics collector needs no apply-flow metadata.
  if (systemSession.getStore()) return undefined;
  try {
    return await readPendingChanges(type, id, detail, observedAt);
  } catch (error) {
    if (!(error instanceof PendingChangesError)) throw error;
    return { unavailable: true };
  }
}

async function withBackupErrors<T>(
  fn: () => Promise<T>,
  input: Parameters<typeof formatBackupError>[1] = {}
): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    unstable_rethrow(e);
    // Do not retain the original error as a cause: it may contain credentials.
    // JSON.parse errors can quote a truncated credential that no longer matches
    // its literal value, so don't forward the parser's response excerpt either.
    const error = e instanceof SyntaxError ? "Dokploy returned an invalid JSON response." : e;
    throw new Error(formatBackupError(error, input));
  }
}

async function requestDokploy<T>(path: string, init: ReqInit = {}): Promise<T> {
  const cookie = await userCookie();
  try {
    return await fetchDokploy<T>(cookie, path, init);
  } catch (error) {
    if (error && typeof error === "object" && "status" in error && error.status === 401) {
      if (systemSession.getStore()) adminCookieCache = null;
      else redirect("/api/session/expired");
    }
    throw error;
  }
}

/** Only the server configuration can select a host. Dokploy procedures are
 * dotted names, sometimes under trpc/, and IDs belong in the query string. */
function dokployProcedureUrl(path: string): string {
  const split = path.indexOf("?");
  const route = split === -1 ? path : path.slice(0, split);
  const trpc = route.startsWith("trpc/");
  const procedure = trpc ? route.slice("trpc/".length) : route;
  if (!/^[A-Za-z]\w*\.[A-Za-z]\w*$/.test(procedure)) {
    throw new Error("Invalid Dokploy procedure.");
  }
  const url = new URL(BASE);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Invalid Dokploy endpoint.");
  }
  const prefix = url.pathname.replace(/\/$/, "");
  url.pathname = `${prefix}/api/${trpc ? "trpc/" : ""}${encodeURIComponent(procedure)}`;
  if (split !== -1) url.search = new URLSearchParams(path.slice(split + 1)).toString();
  return url.href;
}

/** Explicit credentials: API authorization never consults the collector context. */
async function fetchDokploy<T>(cookie: string, path: string, init: ReqInit = {}): Promise<T> {
  const url = dokployProcedureUrl(path);
  let upload: FormData | undefined;
  if (init.sourceZip) {
    const id = (init.body as { applicationId?: unknown })?.applicationId;
    if (path !== "application.dropDeployment" || init.method !== "POST" || typeof id !== "string" || !CONTEXT_ID.test(id)) {
      throw new Error("Invalid upload request.");
    }
    upload = new FormData();
    upload.set("applicationId", id);
    upload.set("zip", new Blob([new Uint8Array(init.sourceZip)], { type: "application/zip" }), "source.zip");
    upload.set("dropBuildPath", "");
  }
  const timeoutMs = upload ? Math.max(DOKPLOY_TIMEOUT_MS, 120_000)
    : STARTS_DATABASE.test(path) ? DATABASE_TIMEOUT_MS : DOKPLOY_TIMEOUT_MS;
  let res: Response;
  try {
    // Walk the origin candidates like authFetch: after a dashboard restart the
    // first cookie'd call may come before any sign-in re-probes the origin.
    const candidates = originCandidates();
    let attempt: Response | null = null;
    for (const origin of candidates) {
      attempt = await fetch(url, {
        method: init.method ?? "GET",
        headers: {
          ...(upload ? {} : { "Content-Type": "application/json" }),
          Origin: origin,
          Cookie: cookie,
        },
        body: upload ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined),
        // Both authorization reads and secret-bearing writes must stay on
        // the configured API. A redirected response cannot establish access.
        redirect: "error",
        cache: "no-store",
        // Bound the call so an unresponsive Dokploy backend can't hang the caller
        // indefinitely.
        signal: init.signal
          ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs),
      });
      // Origin discovery is safe on reads. Never retry an agent mutation.
      if (!upload && (!requestSession.getStore() || init.method !== "POST") && await isInvalidOrigin(attempt)) continue;
      workingOrigin = origin;
      break;
    }
    res = attempt!;
  } catch (e) {
    if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
      throw new Error(/\.(deploy|redeploy|start|reload|saveExternalPort)$/.test(path)
        ? "Dokploy has not answered yet. The service may still be starting. Check its status in a minute."
        : `Dokploy ${path} timed out after ${timeoutMs}ms.`, { cause: e });
    }
    throw e;
  }
  if (res.status === 401) {
    // Dokploy also answers 401 if the account may not do something. Only then its answer has a code.
    const answer: unknown = await res.json().catch(() => null);
    if (answer && typeof answer === "object" && "code" in answer) {
      throw Object.assign(new Error(NOT_ALLOWED), { status: 403 });
    }
    throw Object.assign(new Error("Dokploy session expired."), { status: 401 });
  }
  if (upload) {
    // Upload errors can contain submitted source. Never return or log that body.
    await res.body?.cancel().catch(() => {});
    if (!res.ok) throw Object.assign(new Error("Dokploy did not accept the upload."), { status: res.status });
    return undefined as T;
  }
  if (!res.ok) {
    const body = await res.text();
    // Backup and deploy errors are sanitized and summarized by their callers first;
    // truncating here could expose a partial secret or discard the cause.
    const detail = /^(destination|backup)\.|\.(re)?deploy$/.test(path) ? body : body.slice(0, 300);
    throw Object.assign(new Error(`Dokploy ${path} failed (${res.status}): ${detail}`), {
      status: res.status,
    });
  }
  // Partial authorization reads cannot establish a complete scope. In
  // particular a truncated project list could incorrectly retire grants.
  if ((path === "project.all" || path === "user.get") &&
      (res.status === 206 || res.headers.has("content-range"))) throw new Error("Incomplete Dokploy response.");
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

// --- system probe (admin session) -------------------------------------------
// Only the health probe, collector and detached inventory check use these credentials.
// User-request validation always passes the caller's cookie to fetchDokploy.

let adminCookieCache: string | null = null;

export function hasSystemCredentials(): boolean {
  return Boolean(EMAIL && PASSWORD);
}

/** Background collector only. No request handler may enter this context. */
export async function withSystemSession<T>(fn: () => Promise<T>): Promise<T> {
  if (!hasSystemCredentials()) throw new Error("Collector credentials are not configured.");
  return systemSession.run(adminCookieCache ?? (await adminSignIn()), fn);
}

async function adminSignIn(signal?: AbortSignal): Promise<string> {
  adminCookieCache = await signInToDokploy(EMAIL, PASSWORD, signal);
  return adminCookieCache;
}

/** Only return IDs from a complete admin listing for the requested organization.
 * Never enter a system context from a request handler. The two fixed RPCs use
 * the system cookie explicitly, even within a verified user's request. */
export async function systemProjectIds(organizationId: string): Promise<string[]> {
  const validId = (id: unknown): id is string =>
    typeof id === "string" && CONTEXT_ID.test(id) && !containsSwitchyardCredential(id);
  const unavailable = () => new Error("Cannot verify the project inventory.");
  if (!hasSystemCredentials() || !validId(organizationId)) throw unavailable();
  const signal = AbortSignal.timeout(5_000);
  async function inventory(cookie: string) {
    // A partial listing from a restricted user could retire valid projects.
    // Check membership on both sides of the read, including an empty list.
    async function administrator() {
      const member = await fetchDokploy<{
        role?: unknown; userId?: unknown; organizationId?: unknown; activeOrganizationId?: unknown;
      } | null>(cookie, "user.get", { signal });
      if (!member || !canAdministerWorkspace(member.role) || !validId(member.userId) ||
          member.organizationId !== organizationId || !matchesActiveOrganization(member, [])) throw unavailable();
      return member.userId;
    }
    const user = await administrator();
    const tree = await verifiedProjectTree(cookie, signal);
    const projects = new Set<string>();
    const environments = new Set<string>();
    for (const project of tree) {
      if (project.organizationId !== organizationId || !validId(project.projectId) ||
          projects.has(project.projectId)) throw unavailable();
      projects.add(project.projectId);
      for (const env of project.environments) {
        if (!validId(env?.environmentId) || environments.has(env.environmentId) ||
            (env.projectId !== undefined && env.projectId !== project.projectId)) throw unavailable();
        environments.add(env.environmentId);
      }
    }
    if (await administrator() !== user) throw unavailable();
    return [...projects];
  }
  try {
    const cached = adminCookieCache;
    if (cached) {
      try {
        return await inventory(cached);
      } catch (error) {
        // A cached session can expire between any two reads. Restart the
        // entire check with one new login, never combine the two sessions.
        if (!error || typeof error !== "object" || !("status" in error) ||
            (error.status !== 401 && error.status !== 403)) throw error;
        if (adminCookieCache === cached) adminCookieCache = null;
      }
    }
    return await inventory(adminCookieCache ?? await adminSignIn(signal));
  } catch {
    throw unavailable();
  }
}

/**
 * Cheapest end-to-end probe: admin sign-in (when uncached) + list projects.
 * Used by /api/health?deep=1 so the installer can verify the container ->
 * Dokploy path without parsing the workspace or needing a logged-in user.
 */
export async function ping(): Promise<void> {
  const doFetch = (cookie: string) =>
    fetch(`${BASE}/api/project.all`, {
      method: "GET",
      headers: { "Content-Type": "application/json", Origin: workingOrigin, Cookie: cookie },
      redirect: "error",
      signal: AbortSignal.timeout(DOKPLOY_TIMEOUT_MS),
      cache: "no-store",
    });
  let res = await doFetch(adminCookieCache ?? (await adminSignIn()));
  if (res.status === 401) {
    adminCookieCache = null;
    res = await doFetch(await adminSignIn());
  }
  if (!res.ok) {
    throw new Error(`Dokploy project.all failed (${res.status}).`);
  }
}

// --- projects ---------------------------------------------------------------

// The raw project.all tree (only the parts we use).
interface RawEnvironment {
  environmentId: string;
  projectId?: string;
  name: string;
  isDefault?: boolean;
  postgres: { postgresId: string }[];
  mysql: { mysqlId: string }[];
  mariadb: { mariadbId: string }[];
  mongo: { mongoId: string }[];
  redis: { redisId: string }[];
  applications: { applicationId: string }[];
  compose: { composeId: string }[];
}
interface RawProject {
  projectId: string;
  organizationId?: string;
  name: string;
  env?: string | null;
  environments: RawEnvironment[];
}

async function rawTree(): Promise<RawProject[]> {
  const tree = await request<RawProject[]>("project.all");
  const grant = requestSession.getStore()?.tree;
  if (grant) {
    // A second read can reflect a different active organization. Newly created
    // services may appear, but they must still be in an authorized environment.
    for (const project of tree) {
      const matches = grant.filter(p => p.projectId === project.projectId);
      if (matches.length !== 1 || project.organizationId !== matches[0].organizationId ||
          project.environments.some(env =>
            (env.projectId !== undefined && env.projectId !== project.projectId) ||
            !matches[0].environments.some(e => e.environmentId === env.environmentId))) {
        throw Object.assign(new Error("Cannot verify project scope."), { status: 403 });
      }
    }
  }
  return tree;
}

/** Validate the scoped tree before fan-out to detail, pending storage or Docker.
 * A later project.all response must not expand the request's initial grant. */
function checkContextTree(tree: RawProject[]) {
  const denied = () => { throw Object.assign(new Error("Cannot verify project scope."), { status: 403 }); };
  const verified = requestSession.getStore();
  if (tree.length !== 1) denied();
  const [project] = tree;
  const original = verified?.tree.find((p) => p.projectId === project.projectId);
  if (verified && (!original || original.organizationId !== project.organizationId)) denied();
  const ids = new Set<string>();
  const environments = new Set<string>();
  if (project.environments.length > MAX_CONTEXT_SERVICES) denied();
  for (const env of project.environments) {
    if (typeof env.environmentId !== "string" || !CONTEXT_ID.test(env.environmentId) || environments.has(env.environmentId)
      || (env.projectId !== undefined && env.projectId !== project.projectId)) denied();
    environments.add(env.environmentId);
    const grant = original?.environments.find((e) => e.environmentId === env.environmentId);
    if (verified && !grant) denied();
    for (const type of ["application", "compose", ...ENGINES] as const) {
      const collection = type === "application" ? "applications" : type;
      const key = type + "Id";
      const entries: Record<string, string>[] = env[collection] ?? [];
      if (ids.size + entries.length > MAX_CONTEXT_SERVICES) denied();
      const allowed: Record<string, string>[] = grant?.[collection] ?? [];
      for (const entry of entries) {
        const id = entry?.[key];
        if (typeof id !== "string" || !CONTEXT_ID.test(id) || ids.has(id)
          || (grant && !allowed.some((s) => s[key] === id))) denied();
        ids.add(id);
      }
    }
  }
}

/** The project/environment scope every service carries. */
type Scope = Pick<
  ServiceBase,
  "projectId" | "projectName" | "environmentId" | "environmentName"
>;

/** Flatten the tree into per-service refs: one {id + scope} per extracted id. */
function collectIds(
  tree: RawProject[],
  ids: (env: RawEnvironment) => string[]
): ({ id: string } & Scope)[] {
  const out: ({ id: string } & Scope)[] = [];
  for (const p of tree) {
    for (const env of p.environments) {
      if (env.projectId !== undefined && env.projectId !== p.projectId) {
        throw Object.assign(new Error("Service unavailable."), { status: 403 });
      }
      for (const id of ids(env)) {
        out.push({
          id,
          projectId: p.projectId,
          projectName: p.name,
          environmentId: env.environmentId,
          environmentName: env.name,
        });
      }
    }
  }
  return out;
}

function projectsFromTree(tree: RawProject[]): ProjectNode[] {
  return tree.map((p) => ({
    projectId: p.projectId,
    name: p.name,
    environments: sortEnvironments(p.environments).map((e) => ({
      environmentId: e.environmentId,
      name: e.name,
      isDefault: e.isDefault,
    })),
  }));
}

export async function listProjects(): Promise<ProjectNode[]> {
  return projectsFromTree(await rawTree());
}

async function sharedVariableTarget(projectId: string, environmentId?: string) {
  const project = (await rawTree()).find((p) => p.projectId === projectId);
  if (!project) throw Object.assign(new Error("Project not found or access denied."), { status: 403 });
  const verified = requestSession.getStore();
  if (verified && !verified.tree.some((p) => p.projectId === projectId && p.organizationId === project.organizationId)) {
    throw Object.assign(new Error("Project access changed."), { status: 403 });
  }
  const environment = project.environments.find((e) => e.environmentId === environmentId);
  if (environmentId !== undefined && !environment) {
    throw Object.assign(new Error("Environment does not belong to this project."), { status: 403 });
  }
  return { project, environment };
}

/** Load only the selected scope after checking the current user's project tree. */
export async function getSharedVariables(
  projectId: string,
  environmentId?: string
): Promise<SharedVariables> {
  const { project, environment } = await sharedVariableTarget(projectId, environmentId);
  // v0.30.10 project.all includes project.env, but trims environment columns.
  const detail = environment
    ? await request<{ env: string | null; environmentId?: string; projectId?: string }>(
      `environment.one?environmentId=${encodeURIComponent(environment.environmentId)}`
    )
    : null;
  if ((detail?.environmentId !== undefined && detail.environmentId !== environmentId)
    || (detail?.projectId !== undefined && detail.projectId !== projectId)) {
    throw Object.assign(new Error("Environment does not belong to this project."), { status: 403 });
  }
  return { project: project.env ?? "", environment: detail?.env ?? "" };
}

/** Reference badges/pickers need names only, never the shared values. */
export async function getSharedVariableKeys(
  projectId: string,
  environmentId?: string
): Promise<SharedVariableKeys> {
  const shared = await getSharedVariables(projectId, environmentId);
  return {
    project: Object.keys(variableValues(shared.project)),
    environment: Object.keys(variableValues(shared.environment)),
  };
}

export async function saveSharedVariables(
  projectId: string,
  environmentId: string | undefined,
  scope: SharedScope,
  env: string
): Promise<void> {
  if (scope !== "project" && scope !== "environment") {
    throw new Error("Invalid shared variable scope.");
  }
  if (typeof env !== "string") throw new Error("Variables must be text.");
  const { project, environment } = await sharedVariableTarget(projectId, environmentId);
  // Verified against Dokploy v0.30.10's project/environment update schemas.
  if (scope === "project") {
    await request("project.update", { method: "POST", body: { projectId: project.projectId, env } });
  } else {
    if (!environment) throw new Error("Select an environment first.");
    await request("environment.update", {
      method: "POST",
      body: { environmentId: environment.environmentId, env },
    });
  }
}

/** Check the current user's workspace before reading or editing secret fields. */
export async function requireServiceOwnership(
  type: MountServiceType, id: string, scope?: Pick<Scope, "projectId" | "environmentId">,
): Promise<Scope> {
  if (typeof type !== "string" || !["application", "compose", ...ENGINES].includes(type) ||
      typeof id !== "string" || !id.trim()) {
    throw new Error("Invalid service.");
  }
  const tree = await rawTree();
  const refs = collectIds(tree, (env) => {
    if (type === "application") return (env.applications ?? []).map((a) => a.applicationId);
    if (type === "compose") return (env.compose ?? []).map((c) => c.composeId);
    return ((env[type] ?? []) as Record<string, string>[]).map((item) => item[idKey(type)]);
  });
  const matches = refs.filter((ref) => ref.id === id);
  if (matches.length !== 1 || (scope &&
      (matches[0].projectId !== scope.projectId || matches[0].environmentId !== scope.environmentId))) {
    throw new Error("Service unavailable.");
  }
  return matches[0];
}

// Older Dokploy versions omit some scope columns. Reject any supplied
// identity that disagrees with the tree used to authorize this read.
function checkServiceDetail(
  type: MountServiceType, id: string, scope: Pick<Scope, "projectId" | "environmentId">, detail: object,
) {
  const denied = () => Object.assign(new Error("Service unavailable."), { status: 403 });
  const object = (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw denied();
    return value as Record<string, unknown>;
  };
  const row = object(detail);
  const env = row.environment == null ? undefined : object(row.environment);
  const project = env?.project == null ? undefined : object(env.project);
  const key = type + "Id";
  if ((key in row && row[key] !== id) ||
      [row, env].some(item => item && "environmentId" in item && item.environmentId !== scope.environmentId) ||
      [row, env, project].some(item => item && "projectId" in item && item.projectId !== scope.projectId)) {
    throw denied();
  }
}

/** Read env only after finding the service in the current user's workspace. */
export async function getServiceEnvironment(type: MountServiceType, id: string): Promise<string> {
  const scope = await requireServiceOwnership(type, id);
  const detail = await request<{ env?: string | null }>(
    `${type}.one?${type}Id=${encodeURIComponent(id)}`
  );
  checkServiceDetail(type, id, scope, detail);
  return readReferenceEnvironment(detail.env ?? "");
}

function workspaceEnvironment(env: string | null | undefined): string | null {
  return env == null ? null : readReferenceEnvironment(env, "observe");
}

export async function getServiceWebhook(id: string): Promise<string | null> {
  const scope = await requireServiceOwnership("application", id);
  const detail = await request<{ refreshToken?: string | null }>(
    `application.one?applicationId=${encodeURIComponent(id)}`
  );
  checkServiceDetail("application", id, scope, detail);
  return detail.refreshToken ? `${HOST_ORIGIN}/api/deploy/${detail.refreshToken}` : null;
}

export async function getServiceComposeFile(id: string): Promise<string> {
  const scope = await requireServiceOwnership("compose", id);
  const detail = await request<{ composeFile?: string | null }>(
    `compose.one?composeId=${encodeURIComponent(id)}`
  );
  checkServiceDetail("compose", id, scope, detail);
  return detail.composeFile ?? "";
}

export async function getServiceCommands(type: MountServiceType, id: string): Promise<{
  command: string | null;
  healthCheckSwarm: HealthCheckSwarm | null;
}> {
  const scope = await requireServiceOwnership(type, id);
  const detail = await request<{ command?: string | null; healthCheckSwarm?: HealthCheckSwarm | null }>(
    `${type}.one?${type}Id=${encodeURIComponent(id)}`
  );
  checkServiceDetail(type, id, scope, detail);
  return {
    command: detail.command ?? null,
    healthCheckSwarm: type === "application" ? detail.healthCheckSwarm ?? null : null,
  };
}

/** Server-only source values used to preserve credentials on redacted form saves. */
export async function getApplicationSource(id: string): Promise<{
  gitUrl: string | null;
  dockerImage: string | null;
  registryUrl: string | null;
  username: string | null;
  password: string | null;
  hasManagedPort: boolean;
}> {
  const scope = await requireServiceOwnership("application", id);
  const detail = await request<RawApplicationDetail>(
    `application.one?applicationId=${encodeURIComponent(id)}`
  );
  checkServiceDetail("application", id, scope, detail);
  return {
    gitUrl: detail.customGitUrl ?? null,
    dockerImage: detail.dockerImage ?? null,
    registryUrl: detail.registryUrl ?? null,
    username: detail.username ?? null,
    password: detail.password ?? null,
    hasManagedPort: managedAppPort(detail.env) !== undefined,
  };
}

interface DatabaseImage {
  appName?: string;
  serverId?: string | null;
  dockerImage: string | null;
}

export async function getDatabaseImage(engine: Engine, id: string): Promise<DatabaseImage> {
  const scope = await requireServiceOwnership(engine, id);
  const detail = await getDetail(engine, id);
  checkServiceDetail(engine, id, scope, detail);
  const { appName, serverId, dockerImage } = detail;
  return { appName, serverId, dockerImage: dockerImage ?? null };
}

export async function createProject(name: string): Promise<void> {
  await request("project.create", { method: "POST", body: { name } });
}

export async function renameProject(projectId: string, name: string): Promise<void> {
  await request("project.update", { method: "POST", body: { projectId, name } });
}

export async function removeProject(projectId: string): Promise<void> {
  await request("project.remove", { method: "POST", body: { projectId } });
}

export async function createEnvironment(projectId: string, name: string): Promise<void> {
  await request("environment.create", { method: "POST", body: { projectId, name } });
}

export async function renameEnvironment(environmentId: string, name: string): Promise<void> {
  await request("environment.update", { method: "POST", body: { environmentId, name } });
}

// --- databases --------------------------------------------------------------

interface RawDatabaseDetail {
  name?: string;
  description?: string | null;
  appName?: string;
  applicationStatus?: DatabaseStatus;
  dockerImage?: string | null;
  databaseName?: string | null;
  databaseUser?: string | null;
  databasePassword?: string | null;
  externalPort?: number | null;
  serverId?: string | null;
  server?: { ipAddress?: string | null } | null;
  createdAt?: string | null;
  env?: string | null;
  cpuLimit?: string | null;
  memoryLimit?: string | null;
  cpuReservation?: string | null;
  memoryReservation?: string | null;
  command?: string | null;
  replicas?: number | null;
  mounts?: RawMount[];
  deployments?: RawDeployment[];
}

async function getDetail(engine: Engine, id: string): Promise<RawDatabaseDetail> {
  return request<RawDatabaseDetail>(`${engine}.one?${idKey(engine)}=${encodeURIComponent(id)}`);
}

/** Read a password only after checking the current user's database ownership. */
export async function getDatabasePassword(engine: Engine, id: string): Promise<string> {
  if (!ENGINES.includes(engine) || typeof id !== "string" || !id.trim() || id.length > 256) {
    throw new Error("Invalid database.");
  }
  const tree = await rawTree();
  const owned = collectIds(tree, (env) =>
    ((env[engine] ?? []) as Record<string, string>[]).map((item) => item[idKey(engine)])
  ).filter((ref) => ref.id === id);
  if (owned.length !== 1) throw new Error("Database unavailable.");
  const detail = await getDetail(engine, id);
  checkServiceDetail(engine, id, owned[0], detail);
  if (typeof detail.databasePassword !== "string") throw new Error("Password unavailable.");
  return detail.databasePassword;
}

function databaseExternalHost(detail: RawDatabaseDetail): string | null {
  if (detail.serverId) return detail.server?.ipAddress?.trim() || null;
  const hostIp = process.env.SWITCHYARD_HOST_IP?.trim();
  if (hostIp) return hostIp;
  try {
    return process.env.DOKPLOY_ORIGIN ? new URL(process.env.DOKPLOY_ORIGIN).hostname : null;
  } catch {
    return null;
  }
}

/** List every database in the tree, enriched with detail. */
async function listDatabases(tree: RawProject[], serviceIds?: ReadonlySet<string>): Promise<Database[]> {
  const summaries = ENGINES.flatMap((engine) =>
    collectIds(tree, (env) =>
      ((env[engine] ?? []) as Record<string, string>[]).map((item) => item[idKey(engine)])
    ).filter((ref) => !serviceIds || serviceIds.has(ref.id)).map((ref) => ({ ...ref, engine }))
  );
  const detailed = await Promise.all(
    summaries.map(async (s) => {
      const d = await getDetail(s.engine, s.id);
      checkServiceDetail(s.engine, s.id, s, d);
      return rememberFilledInVariables({
        ...s,
        kind: "database",
        name: d.name ?? s.id,
        description: d.description ?? null,
        appName: d.appName ?? "",
        serverId: d.serverId,
        status: d.applicationStatus ?? "idle",
        dockerImage: d.dockerImage ?? null,
        databaseName: d.databaseName ?? null,
        databaseUser: d.databaseUser ?? null,
        databasePassword: null,
        externalPort: d.externalPort ?? null,
        externalHost: databaseExternalHost(d),
        createdAt: d.createdAt ?? null,
        env: workspaceEnvironment(d.env),
        cpuLimit: d.cpuLimit ?? null,
        memoryLimit: d.memoryLimit ?? null,
        cpuReservation: d.cpuReservation ?? null,
        memoryReservation: d.memoryReservation ?? null,
        command: d.command ?? null,
        replicas: d.replicas ?? null,
        mounts: mapMountTypes(d.mounts),
        deployments: d.deployments ? mapDeployments(d.deployments, {}) : undefined,
      } satisfies Database, d);
    })
  );
  return detailed.sort((a, b) => a.name.localeCompare(b.name));
}

/** Replace a database's environment variables (raw "KEY=value" block). */
export async function saveEnvironment(engine: Engine, id: string, env: string): Promise<void> {
  await request(`${engine}.saveEnvironment`, {
    method: "POST",
    body: { [idKey(engine)]: id, env },
  });
}

export interface CreateDatabaseInput {
  engine: Engine;
  name: string;
  environmentId: string;
  databaseName?: string;
  databaseUser?: string;
  databasePassword: string;
  dockerImage?: string;
}

/** Create a database record. Returns the new id. Field set depends on the engine. */
export async function createDatabase(input: CreateDatabaseInput): Promise<string> {
  const { engine, name, environmentId, databasePassword, dockerImage } = input;
  const body: Record<string, unknown> = { name, environmentId, databasePassword };
  if (dockerImage) body.dockerImage = dockerImage;
  // redis has no databaseName/User; mongo has no databaseName.
  if (engine !== "redis") body.databaseUser = input.databaseUser ?? "admin";
  if (engine !== "redis" && engine !== "mongo")
    body.databaseName = input.databaseName ?? name;
  const created = await request<Record<string, string>>(`${engine}.create`, {
    method: "POST",
    body,
  });
  return created[idKey(engine)];
}

/** Lifecycle actions shared by every service kind. */
export type Action = "deploy" | "start" | "stop" | "remove";

/** Run a lifecycle action against a database. */
export async function databaseAction(engine: Engine, id: string, action: Action): Promise<void> {
  await request(`${engine}.${action}`, {
    method: "POST",
    body: { [idKey(engine)]: id },
  });
}

/** Editable settings on a database (verified accepted by `<engine>.update`). */
export interface DatabasePatch {
  name?: string;
  dockerImage?: string;
  externalPort?: number | null;
  cpuLimit?: string | null;
  memoryLimit?: string | null;
}

/** Patch a database's settings. A new image or limit needs a deployment, a new external port gets one from Dokploy. */
export async function updateDatabase(
  engine: Engine,
  id: string,
  patch: DatabasePatch
): Promise<void> {
  const { externalPort, ...rest } = patch;
  // Dokploy refuses an update without any value.
  if (Object.values(rest).some((value) => value !== undefined)) {
    await request(`${engine}.update`, {
      method: "POST",
      body: { [idKey(engine)]: id, ...rest },
    });
  }
  // External port lives on a dedicated endpoint.
  if (externalPort !== undefined) {
    await request(`${engine}.saveExternalPort`, {
      method: "POST",
      body: { [idKey(engine)]: id, externalPort },
    });
  }
}

/** Swarm can qualify a tag with a registry and digest. A configured pin must match exactly. */
function matchesDatabaseImage(image: string, configured: string): boolean {
  const running = parseImageReference(image);
  const expected = parseImageReference(configured);
  return !!running && !!expected && running.registry === expected.registry && running.repository === expected.repository
    && (expected.digest ? running.digest === expected.digest : running.tag === expected.tag);
}

/**
 * Deploy a database's new image. If it doesn't start, for example because it can't open the
 * data, Docker goes back to the old one. So does Dokploy then: otherwise the next deployment
 * would try the new one again, and Docker would undo every other change together with it.
 */
export async function deployDatabaseImage(
  engine: Engine, id: string, dockerImage: string, before: DatabaseImage,
): Promise<void> {
  // Only the local Swarm can be inspected through this dashboard's socket.
  if (before.serverId !== null || !before.appName || !before.dockerImage || before.dockerImage === dockerImage) {
    return databaseAction(engine, id, "deploy");
  }
  let failure: unknown;
  try {
    await databaseAction(engine, id, "deploy");
  } catch (error) {
    unstable_rethrow(error);
    if (timedOut(error)) throw error; // Dokploy still works on it.
    failure = error;
  }
  let image;
  try {
    image = await imageAfterUpdate(before.appName);
  } catch {
    // Docker may be unavailable. Keep Dokploy's result in that case.
    if (failure) throw failure;
    return;
  }
  if (!image) {
    failure ??= new ReferenceVariableError("Docker has not confirmed the database update. Check its status before retrying.");
  } else if (matchesDatabaseImage(image, before.dockerImage) && !matchesDatabaseImage(image, dockerImage)) {
    // Reuse the full reference Swarm restored, including any resolved digest.
    await updateDatabase(engine, id, { dockerImage: image });
    failure ??= new ReferenceVariableError(newVersionDidNotStart(engine));
  }
  if (failure) throw failure;
}

// --- applications -----------------------------------------------------------

interface RawApplicationDetail extends DeploymentSource {
  serverId?: string | null;
  name?: string;
  appName?: string;
  applicationStatus?: ServiceStatus;
  sourceType?: AppSource | null;
  buildType?: BuildType | null;
  description?: string | null;
  customGitUrl?: string | null;
  customGitBranch?: string | null;
  customGitBuildPath?: string | null;
  watchPaths?: string[] | null;
  autoDeploy?: boolean | null;
  triggerType?: "push" | "tag" | null;
  cleanCache?: boolean | null;
  refreshToken?: string | null;
  owner?: string | null;
  repository?: string | null;
  branch?: string | null;
  buildPath?: string | null;
  gitlabBuildPath?: string | null;
  bitbucketBuildPath?: string | null;
  giteaBuildPath?: string | null;
  azureDevopsBuildPath?: string | null;
  dropBuildPath?: string | null;
  dockerImage?: string | null;
  dockerfile?: string | null;
  dockerContextPath?: string | null;
  dockerBuildStage?: string | null;
  command?: string | null;
  registryUrl?: string | null;
  username?: string | null;
  password?: string | null;
  env?: string | null;
  buildArgs?: string | null;
  buildSecrets?: string | null;
  createEnvFile?: boolean | null;
  createdAt?: string | null;
  cpuLimit?: string | null;
  memoryLimit?: string | null;
  cpuReservation?: string | null;
  memoryReservation?: string | null;
  replicas?: number | null;
  healthCheckSwarm?: HealthCheckSwarm | null;
  restartPolicySwarm?: RestartPolicySwarm | null;
  updateConfigSwarm?: Record<string, unknown> | null;
  rollbackConfigSwarm?: Record<string, unknown> | null;
  domains?: RawDomain[];
  redirects?: {
    redirectId: string;
    regex?: string;
    replacement?: string;
    permanent?: boolean;
  }[];
  ports?: {
    portId: string;
    publishedPort?: number;
    targetPort?: number;
    protocol?: string;
    publishMode?: string;
  }[];
  security?: { securityId: string; username?: string }[];
  mounts?: RawMount[];
  deployments?: RawDeployment[];
}

/** Domain shape returned nested under `application.one` / `compose.one`. */
interface RawDomain {
  uniqueConfigKey?: number;
  customEntrypoint?: string | null;
  domainId: string;
  enabled?: boolean;
  host: string;
  https?: boolean;
  port?: number | null;
  path?: string | null;
  certificateType?: CertificateType | null;
  serviceName?: string | null;
}

/** Deployment shape returned nested under `application.one` / `compose.one`. */
interface RawDeployment extends DeploymentCommitFields {
  [key: string]: unknown;
  deploymentId: string;
  status?: string;
  title?: string;
  createdAt?: string;
  description?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  rollbackId?: string | null;
}

/** Normalize a nested domains array (shared by applications and compose). */
function mapDomains(domains: RawDomain[] | undefined, serverId?: string | null): AppDomain[] {
  const localPort = process.env.SWITCHYARD_LOCAL_HTTP_PORT;
  return (domains ?? []).map((dm) => ({
    domainId: dm.domainId,
    enabled: dm.enabled,
    ...(localPort !== undefined && /\.localhost$/i.test(dm.host) && !dm.https
      ? { localHttpPort: serverId === null ? Number(localPort) : 0 } : {}),
    uniqueConfigKey: dm.uniqueConfigKey,
    customEntrypoint: dm.customEntrypoint ?? null,
    host: dm.host,
    https: dm.https ?? false,
    port: dm.port ?? null,
    path: dm.path ?? null,
    certificateType: dm.certificateType ?? "none",
    serviceName: dm.serviceName ?? null,
  }));
}

/** Only prefer the desktop listener if this viewer opened the dashboard
 * locally. Carry the hint in the snapshot so SSR and hydration agree. */
async function markLocalRoutes(services: Service[]) {
  if (!process.env.SWITCHYARD_LOCAL_HTTP_PORT || systemSession.getStore()) return;
  const local = services.flatMap(s => s.kind === "database" ? [] : s.domains)
    .filter(domain => domain.localHttpPort && domain.enabled !== false);
  if (!local.length) return;
  let request: Headers;
  try { request = await headers(); }
  catch (error) {
    // Detached work may have no browser request. Keep public routes first.
    unstable_rethrow(error);
    return;
  }
  const host = request.get("x-forwarded-host")?.split(",")[0].trim() ?? request.get("host");
  if (host && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host)) {
    for (const domain of local) domain.preferLocalHttp = true;
  }
}

/** Normalize a nested deployments array (shared by applications and compose). */
function mapDeployments(deployments: RawDeployment[] | undefined, source: DeploymentSource): AppDeployment[] {
  return (deployments ?? []).map((dp) => {
    const metadata = normalizeDeploymentMetadata(dp);
    return {
      deploymentId: dp.deploymentId,
      ...(Object.values(metadata).some((value) => value !== null) ? { metadata } : {}),
      status: dp.status ?? "idle",
      title: dp.title ?? dp.description ?? "Deployment",
      createdAt: dp.createdAt ?? "",
      commit: normalizeDeploymentCommit(dp, source),
      description: dp.description ?? null,
      startedAt: dp.startedAt ?? null,
      finishedAt: dp.finishedAt ?? null,
      rollbackId: dp.rollbackId ?? null,
    };
  });
}

/** Exact build/deploy log, authorized by Dokploy with the current user's session. */
export async function readDeploymentLogs(deploymentId: string): Promise<string> {
  return request<string>(
    `deployment.readLogs?deploymentId=${encodeURIComponent(deploymentId)}&tail=10000`
  );
}

/** List every application in the tree, enriched with detail. */
async function listApplications(tree: RawProject[], serviceIds?: ReadonlySet<string>): Promise<Application[]> {
  const refs = collectIds(tree, (env) => (env.applications ?? []).map((a) => a.applicationId))
    .filter((ref) => !serviceIds || serviceIds.has(ref.id));
  return Promise.all(
    refs.map(async ({ id, ...scope }) => {
      const observedAt = Date.now();
      const d = await request<RawApplicationDetail>(
        `application.one?applicationId=${encodeURIComponent(id)}`
      );
      checkServiceDetail("application", id, scope, d);
      const suggestedDomainPort = resolveAppPort({
        port: primaryApplicationDomain(d)?.port,
        env: d.env, image: d.sourceType === "docker" ? d.dockerImage : null,
      });
      const selection = await readBuilderSelection(id);
      return rememberFilledInVariables({
        ...scope,
        pendingChanges: await workspacePendingChanges("application", id, { ...d }, observedAt),
        kind: "application",
        serverId: d.serverId,
        id,
        name: d.name ?? id,
        appName: d.appName ?? "",
        status: d.applicationStatus ?? "idle",
        sourceType: d.sourceType ?? null,
        buildType: d.buildType ?? null,
        builderSelection: selection?.mode === "chosen" || isAutomaticBuilder(selection, d) ? selection : undefined,
        description: d.description ?? null,
        repository:
          d.customGitUrl ?? (d.owner && d.repository ? `${d.owner}/${d.repository}` : null),
        dockerImage: d.dockerImage ?? null,
        dockerfile: d.dockerfile ?? null,
        dockerContextPath: d.dockerContextPath ?? null,
        dockerBuildStage: d.dockerBuildStage ?? null,
        command: d.command ?? null,
        registryUrl: d.registryUrl ?? null,
        registryUsername: d.username ?? null,
        hasRegistryPassword: Boolean(d.password),
        env: workspaceEnvironment(d.env),
        createdAt: d.createdAt ?? null,
        cpuLimit: d.cpuLimit ?? null,
        memoryLimit: d.memoryLimit ?? null,
        cpuReservation: d.cpuReservation ?? null,
        memoryReservation: d.memoryReservation ?? null,
        replicas: d.replicas ?? null,
        healthCheckSwarm: d.healthCheckSwarm ?? null,
        restartPolicySwarm: d.restartPolicySwarm ?? null,
        domains: mapDomains(d.domains, d.serverId),
        suggestedDomainPort,
        redirects: (d.redirects ?? []).map((r) => ({
          redirectId: r.redirectId,
          regex: r.regex ?? "",
          replacement: r.replacement ?? "",
          permanent: r.permanent ?? false,
        })),
        ports: (d.ports ?? []).map((p) => ({
          portId: p.portId,
          publishedPort: p.publishedPort ?? 0,
          targetPort: p.targetPort ?? 0,
          protocol: p.protocol === "udp" ? "udp" : "tcp",
          publishMode: p.publishMode === "ingress" ? "ingress" : "host",
        })),
        security: (d.security ?? []).map((s) => ({
          securityId: s.securityId,
          username: s.username ?? "",
        })),
        deployments: mapDeployments(d.deployments, d),
        mounts: mapMountTypes(d.mounts),
        autoDeploy: d.autoDeploy ?? false,
        triggerType: d.triggerType ?? null,
        cleanCache: d.cleanCache ?? false,
        branch: d.branch ?? d.customGitBranch ?? null,
        // Each kind of source has its own field, and the fields of earlier sources stay filled.
        buildPath: {
          github: d.buildPath, gitlab: d.gitlabBuildPath, bitbucket: d.bitbucketBuildPath, gitea: d.giteaBuildPath,
          "azure-devops": d.azureDevopsBuildPath, git: d.customGitBuildPath, drop: d.dropBuildPath, docker: null,
        }[d.sourceType ?? "docker"] ?? null,
        gitUrl: d.customGitUrl ?? null,
        watchPaths: d.watchPaths ?? [],
        webhookUrl: d.refreshToken
          ? `${HOST_ORIGIN}/api/deploy/${d.refreshToken}`
          : null,
      } satisfies Application, d);
    })
  );
}

/** Create an empty application. Returns the new id. */
export async function createApplication(name: string, environmentId: string): Promise<string> {
  const created = await request<{ applicationId: string }>("application.create", {
    method: "POST",
    body: { name, environmentId },
  });
  return created.applicationId;
}

export interface DockerRegistryPatch {
  /** Empty or omitted credentials preserve their stored values. */
  username?: string | null;
  password?: string | null;
  /** Omit to preserve the registry host; an empty string resets it. */
  registryUrl?: string | null;
  /** Explicitly remove the username, password, and registry host. */
  clearCredentials?: boolean;
}

/** Point an application at an image, preserving untouched registry credentials. */
export async function setAppDockerSource(
  applicationId: string,
  dockerImage: string,
  registry?: DockerRegistryPatch,
  /** Reuse the server-only snapshot already read and authorized by the action. */
  stored?: Pick<RawApplicationDetail, "username" | "password" | "registryUrl"> & { hasManagedPort?: boolean }
): Promise<void> {
  const clear = registry?.clearCredentials === true;
  // saveDockerProvider overwrites all three fields. Read the current secrets
  // server-side so an image-only edit never sends empty credentials.
  const current = clear ? null : stored ?? await request<RawApplicationDetail>(
    `application.one?applicationId=${encodeURIComponent(applicationId)}`
  );
  await request("application.saveDockerProvider", {
    method: "POST",
    body: {
      applicationId,
      dockerImage,
      username: clear ? null : (registry?.username || current?.username) ?? null,
      password: clear ? null : (registry?.password || current?.password) ?? null,
      registryUrl: clear ? null : registry?.registryUrl ?? current?.registryUrl ?? null,
    },
  });
  // Existing applications can switch from a repo to an image. Release the
  // old listener override while preserving any user-owned PORT.
  if (stored?.hasManagedPort) await ensureApplicationPort(applicationId);
}

/**
 * Point an application at a public Git repository (built with Nixpacks, the
 * default build type). No OAuth needed — uses a plain clone URL.
 *
 * `watchPaths` is additive/defaulted so existing call sites are unaffected: an
 * empty list means the deploy webhook fires on any change; a non-empty list
 * restricts it to matching sub-paths (Dokploy's `watchPaths` semantics).
 */
export async function setAppGitSource(
  applicationId: string,
  url: string,
  branch = "main",
  buildPath = "/",
  watchPaths: string[] = []
): Promise<void> {
  await request("application.saveGitProvider", {
    method: "POST",
    body: {
      applicationId,
      customGitUrl: url,
      customGitBranch: branch,
      customGitBuildPath: buildPath,
      watchPaths,
    },
  });
  await ensureApplicationPort(applicationId);
}

// --- push-to-deploy + rollback ----------------------------------------------
// (Added for the Deploys tab. Kept in their own section so the existing
//  application exports above stay untouched.)

/**
 * Enable/disable auto-deploy for an application. When enabled, Dokploy's deploy
 * webhook (`webhookUrl`) triggers a redeploy on push; when disabled the webhook
 * returns 400. `autoDeploy` rides on `application.update` (verified accepted by
 * the `apiUpdateApplication` schema).
 */
export async function setAppAutoDeploy(
  applicationId: string,
  autoDeploy: boolean
): Promise<void> {
  await request("application.update", {
    method: "POST",
    body: { applicationId, autoDeploy },
  });
}

/** Re-check the current user's project tree before reading or updating a service. */
async function assertOwnedGitService(kind: DeployTriggerKind, id: string): Promise<void> {
  if (
    (kind !== "application" && kind !== "compose") ||
    typeof id !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(id)
  ) {
    throw new Error("Invalid service.");
  }
  const tree = await rawTree();
  const owned = tree.some((project) =>
    project.environments.some((environment) =>
      kind === "application"
        ? (environment.applications ?? []).some((app) => app.applicationId === id)
        : (environment.compose ?? []).some((compose) => compose.composeId === id)
    )
  );
  if (!owned) throw new Error("Service not found in your projects.");
}

/** Save deploy trigger settings, defaulting an unset trigger type to push when enabling. */
export async function updateDeployTriggers(
  kind: DeployTriggerKind,
  id: string,
  input: unknown
): Promise<void> {
  const { autoDeploy, watchPaths } = parseDeployTriggers(input);
  await assertOwnedGitService(kind, id);
  const key = kind === "application" ? "applicationId" : "composeId";
  const current = await request<RawApplicationDetail | RawComposeDetail>(
    `${kind}.one?${key}=${encodeURIComponent(id)}`
  );
  if (!isGitSource(current.sourceType)) {
    throw new Error("Deploy triggers require a Git source.");
  }
  await request(`${kind}.update`, {
    method: "POST",
    body: {
      [key]: id,
      autoDeploy,
      watchPaths,
      ...(autoDeploy && current.triggerType == null ? { triggerType: "push" } : {}),
    },
  });
}

/** Change only the branch; saveGitProvider also resets applicationStatus to idle.
 * https://github.com/Dokploy/dokploy/blob/v0.30.10/apps/dokploy/server/api/routers/application.ts#L658-L687
 */
export async function updateAppGitBranch(applicationId: string, branch: string): Promise<void> {
  if (
    typeof branch !== "string" ||
    !branch.trim() ||
    branch.length > 255 ||
    /[\x00-\x1f\x7f]/.test(branch)
  ) {
    throw new Error("Branch must be between 1 and 255 characters without control characters.");
  }
  await assertOwnedGitService("application", applicationId);
  const current = await request<RawApplicationDetail>(
    `application.one?applicationId=${encodeURIComponent(applicationId)}`
  );
  if (current.sourceType !== "git") {
    throw new Error("Branch settings require a custom Git source.");
  }
  await request("application.update", {
    method: "POST",
    body: { applicationId, customGitBranch: branch.trim() },
  });
}

/**
 * Roll an application back to a previous deployment's image snapshot.
 *
 * Dokploy rollbacks are image-based: a deployment only has a `rollbackId` when
 * it was pushed to a registry (rollbacks must be enabled with a registry on the
 * app). This calls Dokploy's `rollback.rollback`, which restores the recorded
 * image for that snapshot. There is no git/commit-level rollback in Dokploy —
 * for Nixpacks apps without a registry, `rollbackId` is null and nothing is
 * rollbackable.
 */
export async function rollbackToDeployment(rollbackId: string): Promise<void> {
  await request("rollback.rollback", {
    method: "POST",
    body: { rollbackId },
  });
}

// --- github app (private repos) ---------------------------------------------

/**
 * A configured Dokploy GitHub App connection (one per installation). Dokploy's
 * `github.githubProviders` returns installed providers only, each shaped as
 * `{ githubId, gitProvider: { name, ... } }`. `githubId` is the handle every
 * downstream call keys off; `name` is the connection's display label.
 */
export interface GithubProvider {
  githubId: string;
  name: string;
}

/** A repository reachable through a GitHub App installation. */
export interface GithubRepository {
  /** Repo owner login (org or user) — the `owner` saveGithubProvider expects. */
  owner: string;
  /** Repo short name — the `repository` saveGithubProvider expects. */
  name: string;
  url: string;
  isPrivate: boolean;
  defaultBranch: string | null;
}

export interface GithubBranch {
  name: string;
}

// Raw shapes from Dokploy / Octokit passthrough (only the fields we read).
interface RawGithubProvider {
  githubId: string;
  gitProvider?: { name?: string | null } | null;
}
interface RawGithubRepo {
  name: string;
  url?: string | null;
  html_url?: string | null;
  private?: boolean;
  default_branch?: string | null;
  owner?: { login?: string | null } | null;
}
interface RawGithubBranch {
  name: string;
}

/** List configured GitHub App connections (installed providers only). */
export async function listGithubProviders(): Promise<GithubProvider[]> {
  const raw = await request<RawGithubProvider[]>("github.githubProviders");
  return (raw ?? []).map((p) => ({
    githubId: p.githubId,
    name: p.gitProvider?.name ?? "GitHub App",
  }));
}

/** List repositories reachable through a GitHub App installation. */
export async function listGithubRepositories(githubId: string): Promise<GithubRepository[]> {
  const raw = await request<RawGithubRepo[]>(
    `github.getGithubRepositories?githubId=${encodeURIComponent(githubId)}`
  );
  return (raw ?? [])
    .map((r) => ({
      owner: r.owner?.login ?? "",
      name: r.name,
      url: r.url ?? r.html_url ?? "",
      isPrivate: r.private ?? false,
      defaultBranch: r.default_branch ?? null,
    }))
    .filter((r) => r.owner && r.name)
    .sort((a, b) => `${a.owner}/${a.name}`.localeCompare(`${b.owner}/${b.name}`));
}

/** List branches of a repository reachable through an installation. */
export async function listGithubBranches(
  githubId: string,
  owner: string,
  repo: string
): Promise<GithubBranch[]> {
  const qs = new URLSearchParams({ githubId, owner, repo }).toString();
  const raw = await request<RawGithubBranch[]>(`github.getGithubBranches?${qs}`);
  return (raw ?? []).map((b) => ({ name: b.name }));
}

export interface GithubSourceInput {
  githubId: string;
  owner: string;
  repository: string;
  branch: string;
  buildPath?: string;
}

/**
 * Point an application at a repo through a Dokploy GitHub App installation.
 * Private repos work because Dokploy clones through the App installation, and
 * the App's push webhook drives auto-deploy: `triggerType: "push"` together
 * with the application's `autoDeploy` flag redeploy on a push to `branch`.
 * `autoDeploy` defaults to true on freshly-created apps; we still set it
 * explicitly (it rides on `application.update`, which accepts every application
 * column) so the behavior holds however the app was created. The save payload
 * mirrors Dokploy's own save-github-provider form.
 */
export async function setAppGithubSource(
  applicationId: string,
  input: GithubSourceInput
): Promise<void> {
  await request("application.saveGithubProvider", {
    method: "POST",
    body: {
      applicationId,
      githubId: input.githubId,
      owner: input.owner,
      repository: input.repository,
      branch: input.branch,
      buildPath: input.buildPath ?? "/",
      triggerType: "push",
      enableSubmodules: false,
      watchPaths: [],
    },
  });
  await request("application.update", {
    method: "POST",
    body: { applicationId, autoDeploy: true },
  });
  await ensureApplicationPort(applicationId);
}

/**
 * Dokploy hosts the GitHub App creation + installation flow (an app-manifest
 * exchange that needs a public callback — not something the BFF can proxy).
 * Surface a deep link to that settings page so the user completes it there,
 * then returns to pick an installation. Uses HOST_ORIGIN — the link opens in
 * the user's browser, which cannot resolve the service-DNS URL.
 */
export function githubConnectUrl(): string {
  return `${HOST_ORIGIN}/dashboard/settings/git-providers`;
}

export interface ApplicationPatch {
  name?: string;
  description?: string;
  cpuLimit?: string | null;
  memoryLimit?: string | null;
  cpuReservation?: string | null;
  memoryReservation?: string | null;
  command?: string | null;
  // Swarm deploy settings. All accepted top-level by `application.update`
  // (createSchema.partial()). The swarm objects are `.strict()` — only send
  // their known keys; pass null to clear the whole object.
  replicas?: number;
  healthCheckSwarm?: HealthCheckSwarm | null;
  restartPolicySwarm?: RestartPolicySwarm | null;
}

export async function updateApplication(id: string, patch: ApplicationPatch): Promise<void> {
  await request("application.update", { method: "POST", body: { applicationId: id, ...patch } });
  await ensureApplicationPort(id);
}

/** Build-strategy settings applied by `application.saveBuildType`. */
export interface BuildTypePatch {
  buildType: BuildType;
  /** Dockerfile-build fields (ignored by other strategies). */
  dockerfile?: string;
  dockerContextPath?: string | null;
  dockerBuildStage?: string | null;
  railpackVersion?: string;
  herokuVersion?: string;
  publishDirectory?: string | null;
  isStaticSpa?: boolean;
}

/**
 * Set an application's build strategy (Nixpacks / Dockerfile / Railpack / …).
 * `application.saveBuildType` requires the Dockerfile and version fields on every
 * call (apiSaveBuildType marks them required), so we fill Dokploy's own defaults
 * for whatever the caller omits. Takes effect on the next deploy.
 */
export async function saveAppBuildType(id: string, patch: BuildTypePatch): Promise<void> {
  const body: Record<string, unknown> = {
    applicationId: id,
    buildType: patch.buildType,
    dockerfile: patch.dockerfile?.trim() || "Dockerfile",
    dockerContextPath: patch.dockerContextPath ?? null,
    dockerBuildStage: patch.dockerBuildStage ?? null,
    herokuVersion: patch.herokuVersion ?? "24",
    railpackVersion: patch.railpackVersion ?? "0.15.4",
  };
  // publishDirectory/isStaticSpa are optional strings/booleans — omit when unset
  // (null would fail their non-nullable zod schema).
  if (patch.publishDirectory != null) body.publishDirectory = patch.publishDirectory;
  if (patch.isStaticSpa !== undefined) body.isStaticSpa = patch.isStaticSpa;
  await request("application.saveBuildType", { method: "POST", body });
  await ensureApplicationPort(id);
}

function primaryApplicationDomain(detail: RawApplicationDetail): RawDomain | undefined {
  // Dokploy's nested domains have no ORDER BY. The serial key retains creation
  // order even when an update moves the underlying row.
  const domains = (detail.domains ?? []).filter(({ port, enabled }) => enabled !== false &&
    typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535);
  if (domains.every((d) => typeof d.uniqueConfigKey === "number" && Number.isInteger(d.uniqueConfigKey) && d.uniqueConfigKey > 0)) {
    domains.sort((a, b) => a.uniqueConfigKey! - b.uniqueConfigKey!);
  }
  return domains.find((domain) => isAutoDomainHost(domain.host, detail.appName)) ?? domains[0];
}

/**
 * A repo build receives PORT before its first build and, if it has a URL, before
 * every explicit deploy. An app that has been deployed with neither keeps the
 * port it chose itself: other apps may call it there. For the same reason, an app
 * stays on the PORT it received when somebody replaces all its variables.
 */
function applicationPortEnvironment(detail: RawApplicationDetail, env: string, port?: number): string {
  if (detail.sourceType === "docker") return withoutManagedAppPort(env);
  if (detail.sourceType !== "drop" && !isGitSource(detail.sourceType) && !detail.buildType) return env;
  const known = port ?? primaryApplicationDomain(detail)?.port ?? managedAppPort(detail.env);
  // A stopped app is idle again, and somebody can delete an app's deployments.
  const deployed = Boolean(detail.deployments?.length) || (detail.applicationStatus ?? "idle") !== "idle";
  if (known == null && deployed && !("PORT" in variableValues(env))) return env;
  return withManagedAppPort(env, resolveAppPort({ port: known, env }));
}

async function readApplicationPortSettings(id: string, expected?: Pick<Scope, "projectId" | "environmentId">): Promise<RawApplicationDetail> {
  try {
    const scope = await requireServiceOwnership("application", id, expected);
    const detail = await request<RawApplicationDetail>(`application.one?applicationId=${encodeURIComponent(id)}`);
    if (!detail || typeof detail !== "object" || Array.isArray(detail)) throw new Error();
    checkServiceDetail("application", id, scope, detail);
    return detail;
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof Error && ["Service unavailable.", "Invalid service."].includes(error.message)) throw error;
    // A failed/invalid response can contain fragments of env or build secrets.
    throw new Error("Could not load application port settings.");
  }
}

function applicationEnvironmentBody(
  id: string,
  env: string,
  current: RawApplicationDetail,
  settings: { buildArgs?: string; buildSecrets?: string; createEnvFile?: boolean } = {},
) {
  // Dokploy requires build fields even for a runtime-only environment change.
  const buildArgs = settings.buildArgs ?? current.buildArgs;
  const buildSecrets = settings.buildSecrets ?? current.buildSecrets;
  const createEnvFile = settings.createEnvFile ?? current.createEnvFile;
  if ((typeof buildArgs !== "string" && buildArgs !== null) ||
      (typeof buildSecrets !== "string" && buildSecrets !== null) ||
      (typeof createEnvFile !== "boolean" && createEnvFile !== null)) {
    throw new Error("Could not load application port settings.");
  }
  return { applicationId: id, env, buildArgs: buildArgs ?? "", buildSecrets: buildSecrets ?? "", createEnvFile: createEnvFile ?? false };
}

async function writeApplicationEnvironment(
  id: string,
  env: string,
  current: RawApplicationDetail,
  settings: { buildArgs?: string; buildSecrets?: string; createEnvFile?: boolean } = {},
  automatic = false,
): Promise<void> {
  const init: ReqInit = { method: "POST", body: applicationEnvironmentBody(id, env, current, settings) };
  try {
    if (automatic) {
      init.body = { ...(init.body as object), env: await prepareReferenceEnvironment(requestDokploy, "application", id, env) };
      // v0.30.10 returns 401 for denied role permissions as well as expired
      // sessions. An optional PORT write must not veto a separately authorized
      // deploy. Dokploy still authenticates each request with the user's cookie.
      // Record the managed PORT before queuing, just like an explicit edit.
      const cookie = await userCookie();
      await trackServiceMutation("application", id, () => fetchDokploy(cookie, "application.saveEnvironment", init));
    } else {
      await request("application.saveEnvironment", init);
    }
  } catch (error) {
    unstable_rethrow(error);
    preserveRequestDenial(error);
    if (automatic && error && typeof error === "object" && "status" in error &&
        (error.status === 401 || error.status === 403)) return;
    if (error instanceof ReferenceVariableError || error instanceof PendingChangesError) throw error;
    throw new Error("Could not save application variables.");
  }
}

// saveEnvironment replaces the complete environment. Serialize dashboard
// readers and writers per application so a late automatic edit cannot restore
// an earlier secret or undo an explicit user change.
// Server actions and API handlers may be in different Next.js bundles.
function withApplicationPortLock<T>(id: string, operation: () => Promise<T>): Promise<T> {
  return exclusive(`application-port:${id}`, operation);
}

const withVariablesLock = <T>(id: string, operation: () => Promise<T>) =>
  withApplicationPortLock(`variables:${id}`, operation);

/**
 * For a reviewed patch, use the same locks, reference handling and pending
 * baseline as a full Variables save. Compute the patch INSIDE the pending lock
 * so a concurrent save cannot be lost. Only patch the requested assignments.
 */
export async function patchServiceEnvironment<T>(
  type: "application" | "compose", id: string, scope: Pick<Scope, "projectId" | "environmentId">,
  apply: boolean, patch: (source: string) => { env?: string; result: T },
): Promise<T> {
  await requireServiceOwnership(type, id, scope);
  const read = async () => {
    const detail = await requestDokploy<Record<string, unknown>>(`${type}.one?${type}Id=${encodeURIComponent(id)}`);
    // Validate every read before recording its pending-change snapshot.
    if (detail[`${type}Id`] !== id || detail.environmentId !== scope.environmentId ||
        ("projectId" in detail && detail.projectId !== scope.projectId) ||
        (typeof detail.env !== "string" && detail.env !== null)) throw new Error("Service unavailable.");
    return detail;
  };
  const plan = (detail: Record<string, unknown>) => patch(readReferenceEnvironment(typeof detail.env === "string" ? detail.env : ""));
  if (!apply) return plan(await read()).result;
  return withApplicationPortLock(id, () => withVariablesLock(id, () =>
    withPendingChangeTracking(type, id, read, async (detail) => {
      const { env: source, result } = plan(detail);
      if (source !== undefined) {
        const env = await prepareReferenceEnvironment(requestDokploy, type, id, source);
        const body = type === "application" ? applicationEnvironmentBody(id, env, detail) : { composeId: id, env };
        await requestDokploy(`${type}.saveEnvironment`, { method: "POST", body });
      }
      return result;
    })));
}

async function syncApplicationPort(id: string, current: RawApplicationDetail, port?: number): Promise<void> {
  if (!current.buildType && current.sourceType !== "docker" && current.sourceType !== "drop" && !isGitSource(current.sourceType)) return;
  if (typeof current.env !== "string" && current.env !== null) {
    throw new Error("Could not load application port settings.");
  }
  // Edit the user's source and fill its links in again, so that the comment that
  // remembers them stays up to date.
  const source = readReferenceEnvironment(current.env ?? "");
  const env = applicationPortEnvironment(current, source, port);
  if (env !== source) await writeApplicationEnvironment(id, env, current, {}, true);
}

/**
 * Only one container can hold a port of the server. Dokploy starts an app's new
 * version before it stops the old one, so the new one would wait for the port
 * until the deployment fails. These rules stop the old version first, and the same
 * on the way back if the new one doesn't run: started first, the old version can
 * wait for the port too, and Dokploy deploys nothing else for ten minutes.
 */
const STOP_FIRST = {
  updateConfigSwarm: { Parallelism: 1, Order: "stop-first", FailureAction: "rollback" },
  rollbackConfigSwarm: { Parallelism: 1, Order: "stop-first" },
};
const SWARM_RULES = ["updateConfigSwarm", "rollbackConfigSwarm"] as const;
const holdsServerPort = (ports: RawApplicationDetail["ports"]) =>
  (ports ?? []).some(({ publishMode }) => publishMode !== "ingress");

/** Set our rules where the app has none, or take away exactly ours. What somebody else set stays as it is. */
async function saveSwarmRules(id: string, current: RawApplicationDetail, wanted: boolean): Promise<void> {
  const isOurs = (name: (typeof SWARM_RULES)[number]) => {
    const [rule, ours] = [Object.entries(current[name] ?? {}), STOP_FIRST[name] as Record<string, unknown>];
    return rule.length === Object.keys(ours).length && rule.every(([key, value]) => ours[key] === value);
  };
  const names = SWARM_RULES.filter((name) => (wanted ? !current[name] : isOurs(name)));
  if (!names.length || (wanted && current.updateConfigSwarm && !isOurs("updateConfigSwarm"))) return;
  try {
    await fetchDokploy(await userCookie(), "application.update", {
      method: "POST",
      body: { applicationId: id, ...Object.fromEntries(names.map((name) => [name, wanted ? STOP_FIRST[name] : null])) },
    });
  } catch (error) {
    // Somebody who may deploy an app, but not change it, still can.
    if (!(error && typeof error === "object" && "status" in error && (error.status === 401 || error.status === 403))) throw error;
  }
}

/** Get an app ready for its next deployment, which `now` says is starting. */
async function syncApplicationSettings(id: string, current: RawApplicationDetail, now = false, port?: number): Promise<void> {
  const holds = holdsServerPort(current.ports);
  // Docker can't be asked about another server.
  const taken = holds && current.appName && current.serverId === null
    ? await findPortOwner(current.appName, (current.ports ?? []).filter((port) => holdsServerPort([port]))).catch(() => null) : null;
  // With our rules the old version would stop for a new one that never gets the port.
  if (taken && now) throw new ReferenceVariableError(`Port ${taken.port} of the server is used by another service (${taken.owner}). Stop that one, or choose another port under Networking.`);
  await syncApplicationPort(id, current, port);
  if (holds && !taken) await saveSwarmRules(id, current, true);
}

async function ensureApplicationPort(id: string, now = false): Promise<void> {
  await withApplicationPortLock(id, async () => syncApplicationSettings(id, await readApplicationPortSettings(id), now));
}

/** The multipart upload queues its own deployment. Recheck the scoped application,
 * builder and visibility under the same lock as an ordinary deployment. */
export async function deployUpload(
  id: string, archive: Buffer, scope: Pick<Scope, "projectId" | "environmentId">,
  options: { buildType: string; private?: boolean; port?: number; signal?: AbortSignal },
): Promise<void> {
  await withApplicationPortLock(id, async () => {
    options.signal?.throwIfAborted();
    const current = await readApplicationPortSettings(id, scope);
    const latest = newestDeployment((current.deployments ?? []).map(row => ({ status: row.status, createdAt: row.createdAt ?? "" })));
    if (current.sourceType !== "drop" || !current.buildType || current.buildType !== options.buildType ||
        latest?.status === "running" || latest?.status === "queued" ||
        (options.private && (current.domains?.length !== 0 || current.ports?.length !== 0))) {
      throw new Error("Application settings changed. Review the upload again.");
    }
    await syncApplicationSettings(id, current, true, options.port);
    options.signal?.throwIfAborted();
    await request("application.dropDeployment", {
      method: "POST", body: { applicationId: id }, sourceZip: archive, signal: options.signal,
    });
  });
}

export async function saveApplicationEnvironment(
  id: string,
  env: string,
  settings: { buildArgs?: string; buildSecrets?: string; createEnvFile?: boolean } = {},
  /** The text that the editor started with, to keep what changed elsewhere since then. */
  loaded?: string,
): Promise<string> {
  return withApplicationPortLock(id, async () => {
    const current = await readApplicationPortSettings(id);
    const wanted = mergeEditorSource(loaded, readReferenceEnvironment(current.env ?? ""), env);
    const savedEnv = applicationPortEnvironment(current, wanted);
    await writeApplicationEnvironment(id, savedEnv, current, settings);
    return savedEnv;
  });
}

export async function applicationAction(id: string, action: Action): Promise<void> {
  // Like compose, applications use delete instead of remove (application.remove
  // does not exist — it 404s, which used to break the Destroy button).
  const proc = action === "remove" ? "delete" : action;
  if (action === "deploy") await ensureApplicationPort(id, true);
  try {
    // A deployment reads the variables, fills in the links and saves them again.
    await withApplicationPortLock(id, () => request(`application.${proc}`, { method: "POST", body: { applicationId: id } }));
  } catch (error) {
    // Dokploy only answers when the app is healthy. That can take longer than we wait for it.
    if (action === "start" && timedOut(error)) await startAllCopies(id);
    throw error;
  }
  if (action === "start") await startAllCopies(id);
}

/** Dokploy starts an app with one copy, even if its settings ask for more. */
async function startAllCopies(id: string): Promise<void> {
  try {
    const { appName, serverId, replicas } = await readApplicationPortSettings(id);
    if (appName && serverId === null && replicas && replicas > 1) await scaleService(appName, replicas);
  } catch {
    // The app runs. The next deployment starts the other copies.
  }
}

/** Check the user's project tree before applying a narrowly scoped deploy option. */
export async function applyDeployOptions(id: string, input: DeployOptionsRequest): Promise<void> {
  const { procedure, body } = buildDeployOptionsPayload(id, input);
  const applications = collectIds(await rawTree(), (env) =>
    (env.applications ?? []).map((app) => app.applicationId)
  );
  if (!applications.some((app) => app.id === id)) throw new Error("Unknown application.");
  const readReady = async () => {
    const app = await request<RawApplicationDetail>(
      `application.one?applicationId=${encodeURIComponent(id)}`
    );
    const latest = newestDeployment(mapDeployments(app.deployments, app));
    let status = app.applicationStatus ?? "idle";
    if (latest?.status === "running" || latest?.status === "queued") {
      status = "running";
    } else if (status === "running" && latest && ["done", "error", "cancelled", "canceled"].includes(latest.status)) {
      // Dokploy can retain applicationStatus=running after the deployment has
      // finished. Keep idle/source-readiness checks, but use the actual terminal
      // result when removing this stale busy gate.
      status = latest.status === "done" ? "done" : "error";
    }
    const state = getDeployOptionsState({
      pending: false,
      status,
      sourceType: app.sourceType ?? null,
    });
    const disabled = input.kind === "clean-cache" ? state.cacheDisabled
      : input.kind === "deploy" ? state.deployDisabled : state.redeployDisabled;
    if (disabled) {
      throw new Error("Application is not ready.");
    }
    return app;
  };
  await readReady();
  if (input.kind !== "clean-cache") {
    // Also notice source/build-root edits made in Dokploy before a manual build.
    // Stay outside the port lock: saving a detected builder takes it itself.
    const { autoDetectAppBuilder } = await import("./builder-auto");
    await autoDetectAppBuilder(id);
  }
  await withApplicationPortLock(id, async () => {
    // cleanCache is persistent in Dokploy 0.30.10. Saving never queues a build;
    // temporarily toggling it around an asynchronous deploy would race the worker.
    if (input.kind !== "clean-cache") await syncApplicationSettings(id, await readReady(), true);
    await request(procedure, { method: "POST", body });
  });
}

export interface DomainInput {
  host: string;
  port: number;
  https: boolean;
  certificateType: CertificateType;
  path?: string;
}

/** Return only certificate readiness; never send instance settings to the client. */
export async function domainHttpsConfigured(): Promise<boolean> {
  // Dokploy exposes this read via tRPC, with a SuperJSON response envelope.
  const response = await request<{
    result?: { data?: { json?: { letsEncryptEmail?: string | null } | null } };
  }>("trpc/settings.getWebServerSettings");
  return hasPublicLetsEncryptEmail(response?.result?.data?.json?.letsEncryptEmail);
}

/**
 * Create a domain (public URL) for an application. HTTPS + certificateType are
 * caller-controlled: Let's Encrypt needs the host to answer on 80/443, so a
 * local/no-ingress setup should pass https:false + certificateType:"none".
 */
export async function createDomain(
  applicationId: string,
  input: DomainInput,
): Promise<void> {
  parseAppPort(input.port);
  await withApplicationPortLock(applicationId, async () => {
    const app = await readApplicationPortSettings(applicationId);
    const path = input.path ?? "/";
    // A prior request may have created the URL before saveEnvironment failed.
    // Retrying that same operation should finish the save without adding a URL.
    const exists = app.domains?.some((d) => d.host === input.host && (d.path ?? "/") === path &&
      d.port === input.port && (d.https ?? false) === input.https &&
      (d.certificateType ?? "none") === input.certificateType);
    if (!exists) {
      await request("domain.create", {
        method: "POST",
        body: { applicationId, host: input.host, port: input.port, https: input.https, certificateType: input.certificateType, path },
      });
    }
    try {
      await syncApplicationPort(applicationId, await readApplicationPortSettings(applicationId));
    } catch (error) {
      unstable_rethrow(error);
      // Generating again would mint a different hostname. The URL already exists.
      throw new Error(`Domain ${input.host} is attached. Redeploy the application to retry PORT synchronization.`);
    }
  });
}

/** Keep domain updates scoped to the fields the caller actually edited. */
export async function updateDomain(
  domainId: string,
  input: DomainInput | { applicationId: string; expectedPort: number; port: number },
): Promise<void> {
  parseAppPort(input.port);
  const domain = await request<RawDomain & { applicationId?: string | null }>(
    `domain.one?domainId=${encodeURIComponent(domainId)}`
  );
  const applicationId = domain.applicationId;
  if (!("host" in input) && applicationId !== input.applicationId) throw new Error("Domain unavailable.");

  const update = (current: RawDomain) => {
    const fields = "host" in input ? {
      host: input.host, https: input.https, certificateType: input.certificateType, path: input.path ?? "/",
    } : { host: current.host };
    return request("domain.update", {
      method: "POST", body: { domainId, port: input.port, ...fields },
    });
  };

  if (!applicationId) {
    await update(domain);
    return;
  }

  await withApplicationPortLock(applicationId, async () => {
    const app = await readApplicationPortSettings(applicationId);
    const current = app.domains?.find((item) => item.domainId === domainId);
    if (!current) throw new Error("Domain unavailable.");
    if (!("host" in input) && (current.port !== input.expectedPort || current.enabled === false)) {
      throw new Error("The domain port has changed.");
    }
    const primary = primaryApplicationDomain(app);
    const managedPort = managedAppPort(app.env);
    await update(current);
    // Only editing the primary route moves aliases. A secondary route may
    // deliberately move away from the shared listener (for example, metrics).
    if (app.sourceType !== "docker" && primary?.domainId === domainId && managedPort !== undefined && input.port !== managedPort) {
      for (const alias of app.domains ?? []) {
        if (alias.domainId === domainId || alias.enabled === false || alias.port !== managedPort) continue;
        await request("domain.update", {
          method: "POST", body: { domainId: alias.domainId, host: alias.host, port: input.port },
        });
      }
    }
    await syncApplicationPort(applicationId, await readApplicationPortSettings(applicationId));
  });
}

/** Remove a domain. `domain.delete` (apiFindDomain) takes just the domainId. */
export async function deleteDomain(domainId: string, applicationId?: string): Promise<void> {
  const remove = () => request("domain.delete", { method: "POST", body: { domainId } });
  if (!applicationId) {
    await remove();
    return;
  }
  await withApplicationPortLock(applicationId, async () => {
    let app = await readApplicationPortSettings(applicationId);
    if (!Array.isArray(app.domains)) throw new Error("Could not load application domains.");
    const attached = app.domains.some((domain) => domain.domainId === domainId);
    if (attached) {
      const wasPrimary = primaryApplicationDomain(app)?.domainId === domainId;
      await remove();
      if (!wasPrimary || managedAppPort(app.env) === undefined) return;
      app = await readApplicationPortSettings(applicationId);
    }
    // Deletion may already have succeeded on a previous attempt. A webhook
    // deployment reads stored env directly, so reconcile the surviving URL now.
    if (managedAppPort(app.env) !== undefined && primaryApplicationDomain(app)) {
      await syncApplicationPort(applicationId, app);
    }
  });
}

/**
 * Create a domain (public URL) for a service inside a compose stack. Unlike an
 * application domain, Dokploy routes on the compose id plus the name of the
 * compose service to target (`serviceName`, e.g. "kong" in Supabase) and needs
 * an explicit `domainType: "compose"` (the create procedure branches on it).
 */
export async function createComposeDomain(
  composeId: string,
  serviceName: string,
  host: string,
  port = 80,
  opts?: { https?: boolean; certificateType?: CertificateType }
): Promise<void> {
  await request("domain.create", {
    method: "POST",
    body: {
      composeId,
      serviceName,
      host,
      port,
      https: opts?.https ?? true,
      certificateType: opts?.certificateType ?? "letsencrypt",
      domainType: "compose",
    },
  });
}

// Redirects and security apply at once, ports with the next deploy.
// Redirect/security payloads verified against Dokploy v0.30.10.
// All three arrays ride along on `application.one`.

/** Check the current user's project tree before accessing HTTP configuration. */
export async function assertApplicationAccess(
  applicationId: string,
  child?: { kind: "redirects" | "security"; id: string }
): Promise<void> {
  if (typeof applicationId !== "string" || !applicationId.trim()) {
    throw new Error("Application is required.");
  }
  const tree = await rawTree();
  const allowed = tree.some((project) =>
    (project.environments ?? []).some((env) =>
      (env.applications ?? []).some((app) => app.applicationId === applicationId)
    )
  );
  if (!allowed) throw new Error("Application not found in your projects.");
  if (child) {
    if (typeof child.id !== "string" || !child.id.trim()) {
      throw new Error("HTTP setting is required.");
    }
    const app = await request<RawApplicationDetail>(
      `application.one?applicationId=${encodeURIComponent(applicationId)}`
    );
    const found = child.kind === "redirects"
      ? app.redirects?.some((row) => row.redirectId === child.id)
      : app.security?.some((row) => row.securityId === child.id);
    if (!found) throw new Error("HTTP setting not found in this application.");
  }
}

/** Add a proxy path-rewrite redirect to an application. */
export async function createRedirect(
  applicationId: string,
  input: { regex: string; replacement: string; permanent: boolean }
): Promise<void> {
  const { regex, replacement, permanent } = input;
  await request("redirects.create", { method: "POST", body: { applicationId, regex, replacement, permanent } });
}

export async function updateRedirect(
  redirectId: string,
  input: { regex: string; replacement: string; permanent: boolean }
): Promise<void> {
  const { regex, replacement, permanent } = input;
  await request("redirects.update", { method: "POST", body: { redirectId, regex, replacement, permanent } });
}

export async function deleteRedirect(redirectId: string): Promise<void> {
  await request("redirects.delete", { method: "POST", body: { redirectId } });
}

/** Publish a container port (publishedPort -> targetPort) for an application. */
export async function createPort(
  applicationId: string,
  input: {
    publishedPort: number;
    targetPort: number;
    protocol: "tcp" | "udp";
    publishMode: "host" | "ingress";
  }
): Promise<void> {
  await request("port.create", { method: "POST", body: { applicationId, ...input } });
  try {
    // Now, because a push to the repository can start the next deployment.
    await ensureApplicationPort(applicationId);
  } catch (error) {
    unstable_rethrow(error); // The port is saved. A deployment from here tries this again.
  }
}

export async function deletePort(portId: string, applicationId: string): Promise<void> {
  await withApplicationPortLock(applicationId, async () => {
    const current = await readApplicationPortSettings(applicationId);
    const ports = current.ports ?? [];
    if (!ports.some((port) => port.portId === portId)) throw new Error("Port not found in this application.");
    // Before the port: a deployment adds missing rules, but none removes them.
    if (!holdsServerPort(ports.filter((port) => port.portId !== portId))) await saveSwarmRules(applicationId, current, false);
    await request("port.delete", { method: "POST", body: { portId } });
  });
}

/** Add an HTTP basic-auth credential guarding an application. */
export async function createSecurity(
  applicationId: string,
  input: { username: string; password: string }
): Promise<void> {
  const { username, password } = input;
  await request("security.create", { method: "POST", body: { applicationId, username, password } });
}

export async function updateSecurity(
  securityId: string,
  input: { username: string; password: string }
): Promise<void> {
  const { username, password } = input;
  await request("security.update", { method: "POST", body: { securityId, username, password } });
}

export async function deleteSecurity(securityId: string): Promise<void> {
  await request("security.delete", { method: "POST", body: { securityId } });
}

// --- auto-URL: mint a reachable public URL on deploy ------------------------
//
// On the Linux path Dokploy runs Traefik on 80/443 and can route a wildcard
// host that resolves to the host IP with no DNS setup. We prefer Dokploy's
// built-in `domain.generateDomain`, which returns a `*.sslip.io` host on newer
// Dokploy versions, or `*.traefik.me` on older versions. traefik.me domains use
// a shared cert, so they are created with certificateType "none" (a Let's
// Encrypt request for traefik.me just hits rate limits and fails). When Dokploy
// can't produce a usable host (e.g. it couldn't detect the server IP) we fall
// back to `<appName>-<hex>-<dashed-IP>.sslip.io` — the CLI hands us the
// host's advertise IP — and request a real Let's Encrypt cert for it.
//
// The whole feature is gated on SWITCHYARD_HOST_IP, which the CLI sets only on
// the Linux platform (where Traefik is managed). On Docker Desktop and in dev
// mode it is unset, so auto-URL is a no-op and a deploy simply leaves the app
// without a domain.

/** True for hosts we mint automatically (traefik.me / sslip.io wildcards). */
export function isAutoDomainHost(host: string, appName?: string): boolean {
  return parseAutoDomainHost(host, appName) !== null;
}

/**
 * Ask Dokploy for a generated wildcard host for `appName`. Returns the
 * bare hostname, or null when the procedure is unavailable / returns nothing
 * usable. `domain.generateDomain` only computes a host string — it does not
 * persist a domain, so the caller still creates one.
 */
async function generateDokployHost(appName: string, hostIp: string): Promise<string | null> {
  try {
    const res = await request<unknown>("domain.generateDomain", {
      method: "POST",
      body: { appName },
    });
    const host =
      typeof res === "string"
        ? res
        : ((res as { domain?: string; host?: string } | null)?.domain ??
          (res as { host?: string } | null)?.host ??
          null);
    // A saved Dokploy IP can lag behind the CLI's refreshed address. This is
    // only a newly generated candidate; existing URLs change via explicit repair.
    return typeof host === "string" ? replaceAutoDomainIp(host.trim(), hostIp, appName) : null;
  } catch {
    return null;
  }
}

/** Create a domain with an explicit cert type (used by the auto-URL variants). */
async function createDomainRecord(
  applicationId: string,
  host: string,
  port: number,
  certificateType: "none" | "letsencrypt"
): Promise<void> {
  await request("domain.create", {
    method: "POST",
    body: { applicationId, host, port, https: true, certificateType },
  });
}

/**
 * Mint a public URL for a freshly-deployed application and return its host and
 * port, or null when auto-URL isn't available (no SWITCHYARD_HOST_IP → Docker
 * Desktop / dev). Idempotent: if the app already carries an auto-domain the
 * existing one is returned without creating a second one.
 */
export async function ensureAutoDomain(
  applicationId: string, explicitPort?: number, dockerfilePort?: number
): Promise<{ host: string; port?: number | null } | null> {
  const hostIp = process.env.SWITCHYARD_HOST_IP?.trim();
  if (!hostIp || !isHostIpv4(hostIp)) return null; // Docker Desktop / dev: no-op.

  return withApplicationPortLock(applicationId, async () => {
    // One call gives us both the appName (for the generator / sslip.io host) and
    // the current domains (so redeploys don't stack duplicate auto-domains).
    const detail = await readApplicationPortSettings(applicationId);
    const appName = detail.appName ?? "";
    if (!appName) return null;
    const primary = primaryApplicationDomain(detail);
    const existingAuto = (detail.domains ?? []).find((domain) => isAutoDomainHost(domain.host, appName));
    if (existingAuto) {
      await syncApplicationPort(applicationId, detail);
      return { host: existingAuto.host, port: existingAuto.port };
    }

    // Inspect local images first, then bounded public registry metadata for cold images.
    const image = detail.sourceType === "docker" ? detail.dockerImage : null;
    // Saving a detected builder already wrote a managed default PORT; the
    // Dockerfile's own EXPOSE is better evidence than that default.
    const env = image || dockerfilePort !== undefined ? withoutManagedAppPort(detail.env ?? "") : detail.env;
    const configured = explicitPort ?? primary?.port ?? environmentAppPort(env);
    const privateRegistry = Boolean(detail.registryUrl || detail.username || detail.password);
    const port = resolveAppPort({
      port: configured, image,
      exposedPorts: configured != null ? []
        : dockerfilePort !== undefined ? [`${dockerfilePort}/tcp`]
          : image ? await readImageExposedPorts(image, !privateRegistry) : [],
    });
    await syncApplicationPort(applicationId, detail, port);
    const generated = await generateDokployHost(appName, hostIp);
    if (generated) {
      await createDomainRecord(applicationId, generated, port, generatedCertificateType(generated));
      return { host: generated, port };
    }
    const host = fallbackAutoHost(appName, hostIp);
    await createDomainRecord(applicationId, host, port, "letsencrypt");
    return { host, port };
  });
}

/**
 * Before the first pull, an image's port can be a guess: its registry may be
 * private, one we don't ask, or refuse because of too many requests. So look at
 * the image once Dokploy has pulled it, and correct the port of the app's URLs,
 * unless somebody has changed the guess by then.
 */
export async function correctImagePort(applicationId: string, guess: number, minutes = 15): Promise<void> {
  for (const end = Date.now() + minutes * 60_000; Date.now() < end; await new Promise((next) => setTimeout(next, 5000))) {
    try {
      // Read again each time: somebody may correct the image's name, set PORT or add a URL.
      const detail = await readApplicationPortSettings(applicationId);
      const { sourceType, dockerImage: image, serverId, env } = detail;
      // An app on another server never has its image here.
      if (sourceType !== "docker" || !image || serverId !== null) return;
      const exposedPorts = await readLocalImagePorts(image);
      if (!exposedPorts) continue;
      const port = resolveAppPort({ env, image, exposedPorts });
      if (port === guess) return;
      for (const domain of detail.domains ?? []) {
        if (domain.port !== guess || domain.enabled === false) continue;
        await updateDomain(domain.domainId, { applicationId, expectedPort: guess, port });
      }
      return;
    } catch (error) {
      unstable_rethrow(error);
      if (error instanceof Error && error.message === "Service unavailable.") return; // The app is gone.
      // Dokploy can be too busy to answer while it pulls the image.
    }
  }
}

/** A host + cert profile the "Generate URL" button attaches to a service. */
export interface GeneratedHost {
  host: string;
  https: boolean;
  certificateType: "none" | "letsencrypt";
}

/** Lowercase, DNS-label-safe slug for the host prefix; never empty. */
function domainSlug(name: string): string {
  const s = (name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s || "app";
}

/** Keep new fallback URLs recognizable for later IP repair and DNS-label safe. */
function fallbackAutoHost(name: string, hostIp: string): string {
  const prefix = domainSlug(name).slice(0, 40).replace(/-+$/, "");
  return `${prefix}-${randomBytes(3).toString("hex")}-${hostIp.replaceAll(".", "-")}.sslip.io`;
}

function generatedCertificateType(host: string): "none" | "letsencrypt" {
  return /\.traefik\.me$/i.test(host) ? "none" : "letsencrypt";
}

/**
 * Compute (but do NOT persist) a host for the "Generate URL" button. The caller
 * attaches it with the form's own port/service selection. Two modes, matching
 * the auto-URL conventions above:
 *
 *  - Docker Desktop / dev (no SWITCHYARD_HOST_IP): `<slug>-<rand>.localhost`,
 *    which the local Traefik ingress routes over plain HTTP — so https:false and
 *    certificateType "none" (Let's Encrypt can't issue for `.localhost`).
 *  - Linux / hostIp: reuse Dokploy's `domain.generateDomain` with the current
 *    host IP; use Let's Encrypt for sslip.io and the shared cert for traefik.me.
 *    If unavailable, mint a recognizable sslip.io fallback.
 */
export async function generateHostFor(name: string): Promise<GeneratedHost> {
  const slug = domainSlug(name);
  const hostIp = process.env.SWITCHYARD_HOST_IP?.trim();
  if (!hostIp) {
    if (process.env.SWITCHYARD_LOCAL_HTTP_PORT === "0") {
      throw new Error("Local routing is off. Run `switchyard local-ingress up` on this computer, then try again.");
    }
    return { host: `${randomServiceName(slug.slice(0, 56))}.localhost`, https: false, certificateType: "none" };
  }
  if (!isHostIpv4(hostIp)) throw new Error("Host IP must be a valid IPv4 address.");
  const generated = await generateDokployHost(slug, hostIp);
  if (generated) return { host: generated, https: true, certificateType: generatedCertificateType(generated) };
  return { host: fallbackAutoHost(slug, hostIp), https: true, certificateType: "letsencrypt" };
}

// --- schedules --------------------------------------------------------------

/** Which shell Dokploy runs the scheduled command with (docker exec <shell> -c). */
export type ShellType = "bash" | "sh";

/**
 * A cron job attached to an application. Dokploy runs `command` inside the
 * app's running container on `cronExpression`. (Dokploy also supports compose/
 * server schedules; we only surface application schedules.)
 */
export interface Schedule {
  scheduleId: string;
  name: string;
  cronExpression: string;
  command: string;
  shellType: ShellType;
  enabled: boolean;
  timezone: string | null;
  createdAt: string | null;
}

interface RawSchedule {
  scheduleId: string;
  name?: string;
  cronExpression?: string;
  command?: string;
  shellType?: ShellType;
  enabled?: boolean;
  timezone?: string | null;
  createdAt?: string | null;
}

function toSchedule(r: RawSchedule): Schedule {
  return {
    scheduleId: r.scheduleId,
    name: r.name ?? "",
    cronExpression: r.cronExpression ?? "",
    command: r.command ?? "",
    shellType: r.shellType ?? "bash",
    enabled: r.enabled ?? true,
    timezone: r.timezone ?? null,
    createdAt: r.createdAt ?? null,
  };
}

/** List an application's schedules (oldest first, as Dokploy returns them). */
export async function listSchedules(applicationId: string): Promise<Schedule[]> {
  const raw = await request<RawSchedule[]>(
    `schedule.list?id=${encodeURIComponent(applicationId)}&scheduleType=application`
  );
  return (raw ?? []).map(toSchedule);
}

export interface CreateScheduleInput {
  applicationId: string;
  name: string;
  cronExpression: string;
  command: string;
  shellType?: ShellType;
  enabled?: boolean;
}

/** Create a cron job that runs a command inside an application's container. */
export async function createSchedule(input: CreateScheduleInput): Promise<void> {
  await request("schedule.create", {
    method: "POST",
    body: {
      scheduleType: "application",
      applicationId: input.applicationId,
      name: input.name,
      cronExpression: input.cronExpression,
      command: input.command,
      shellType: input.shellType ?? "bash",
      enabled: input.enabled ?? true,
    },
  });
}

/**
 * Full editable field set for an update. Dokploy's `schedule.update` reuses the
 * create schema, so name/cronExpression/command are required on every call —
 * even an enable/disable toggle must resend them.
 */
export interface UpdateScheduleInput {
  name: string;
  cronExpression: string;
  command: string;
  shellType: ShellType;
  enabled: boolean;
}

export async function updateSchedule(
  scheduleId: string,
  input: UpdateScheduleInput
): Promise<void> {
  await request("schedule.update", { method: "POST", body: { scheduleId, ...input } });
}

export async function deleteSchedule(scheduleId: string): Promise<void> {
  await request("schedule.delete", { method: "POST", body: { scheduleId } });
}

/** Trigger a schedule immediately (run-now); the container must be running. */
/** Runs a schedule now. Dokploy can answer HTTP 200 with `status: "error"`, so return it. */
export async function runSchedule(scheduleId: string): Promise<{ status?: string } | null> {
  return request<{ status?: string } | null>("schedule.runManually", { method: "POST", body: { scheduleId } });
}

/** A schedule's executions (Dokploy records each run as a deployment of type "schedule"). */
export async function listScheduleExecutions(scheduleId: string): Promise<AppDeployment[]> {
  return (await request<AppDeployment[] | null>(
    `deployment.allByType?id=${encodeURIComponent(scheduleId)}&type=schedule`
  )) ?? [];
}

// --- mounts (persistent volumes) --------------------------------------------

/** Dokploy's mount kinds. `file` writes inline content into the container. */
export type MountType = "volume" | "bind" | "file";
/** The `serviceType` a service is addressed by in the mounts API (superset of our kinds). */
export type MountServiceType = Engine | "application" | "compose";

export interface Mount {
  mountId: string;
  type: MountType;
  /** Path inside the container the mount is exposed at. */
  mountPath: string;
  /** Named Docker volume (type=volume). */
  volumeName: string | null;
  /** Host path bind-mounted in (type=bind). */
  hostPath: string | null;
  /** File name written from `content` (type=file). */
  filePath: string | null;
  /** Inline file contents (type=file). */
  content: string | null;
}

interface RawMount {
  mountId: string;
  type?: MountType;
  mountPath?: string | null;
  volumeName?: string | null;
  hostPath?: string | null;
  filePath?: string | null;
  content?: string | null;
}

/** Deletion summaries need mount counts, never file contents or host paths. */
function mapMountTypes(mounts: RawMount[] | undefined): { type: MountType }[] | undefined {
  return mounts?.map((mount) => ({ type: mount.type ?? "volume" }));
}

/** Check the current user's project tree before reading or mutating mounts. */
async function assertMountService(
  serviceType: MountServiceType,
  serviceId: string
): Promise<void> {
  if (![...ENGINES, "application", "compose"].includes(serviceType) || !serviceId) {
    throw new Error("Unknown service.");
  }
  const tree = await rawTree();
  const refs = collectIds(tree, (env) => {
    if (serviceType === "application") return (env.applications ?? []).map((a) => a.applicationId);
    if (serviceType === "compose") return (env.compose ?? []).map((c) => c.composeId);
    return (env[serviceType] ?? []).map((db) => (db as Record<string, string>)[idKey(serviceType)]);
  });
  if (!refs.some((ref) => ref.id === serviceId)) throw new Error("Unknown service.");
}

function mapMounts(raw: RawMount[] | undefined): Mount[] {
  return (raw ?? []).map((m) => ({
    mountId: m.mountId,
    type: m.type ?? "volume",
    mountPath: m.mountPath ?? "",
    volumeName: m.volumeName ?? null,
    hostPath: m.hostPath ?? null,
    filePath: m.filePath ?? null,
    content: m.content ?? null,
  }));
}

/** Mounts of any service ID: checks the workspace scope before every read. */
export async function listMounts(
  serviceType: MountServiceType,
  serviceId: string
): Promise<Mount[]> {
  await assertMountService(serviceType, serviceId);
  return readMounts(serviceType, serviceId);
}

/** Only for a service that this request already found in the current user's
 * workspace. v0.30.10 application.one includes mounts. */
export async function readMounts(
  serviceType: MountServiceType,
  serviceId: string
): Promise<Mount[]> {
  if (serviceType === "application") {
    const app = await request<RawApplicationDetail>(
      `application.one?applicationId=${encodeURIComponent(serviceId)}`
    );
    return mapMounts(app.mounts);
  }
  return mapMounts(await request<RawMount[]>(
    `mounts.listByServiceId?serviceType=${serviceType}&serviceId=${encodeURIComponent(serviceId)}`
  ));
}

export interface CreateMountInput {
  serviceType: MountServiceType;
  serviceId: string;
  type: MountType;
  mountPath: string;
  volumeName?: string;
  hostPath?: string;
  filePath?: string;
  content?: string;
}

/** Attach a new mount. The service must be redeployed for it to take effect. */
export async function createMount(input: CreateMountInput): Promise<void> {
  await request("mounts.create", { method: "POST", body: input });
}

export interface MountPatch {
  type?: MountType;
  mountPath?: string;
  volumeName?: string;
  hostPath?: string;
  filePath?: string;
  content?: string;
}

/** Edit an existing mount. Changes need a redeploy to reach the container. */
export async function updateMount(mountId: string, patch: MountPatch): Promise<void> {
  await request("mounts.update", { method: "POST", body: { mountId, ...patch } });
}

export async function removeMount(mountId: string): Promise<void> {
  await request("mounts.remove", { method: "POST", body: { mountId } });
}

// --- compose ----------------------------------------------------------------

interface RawComposeDetail extends DeploymentSource {
  serverId?: string | null;
  name?: string;
  description?: string | null;
  appName?: string;
  composeStatus?: ServiceStatus;
  sourceType?: AppSource | "raw" | null;
  autoDeploy?: boolean | null;
  watchPaths?: string[] | null;
  triggerType?: "push" | "tag" | null;
  composeType?: string | null;
  composeFile?: string | null;
  env?: string | null;
  createdAt?: string | null;
  domains?: RawDomain[];
  deployments?: RawDeployment[];
  mounts?: RawMount[];
}

export const STARTER_COMPOSE = `services:
  web:
    image: nginx:alpine
    ports:
      - 8080:80
`;

/** List every compose stack in the tree, enriched with detail. */
async function listCompose(tree: RawProject[], serviceIds?: ReadonlySet<string>): Promise<ComposeService[]> {
  const refs = collectIds(tree, (env) => (env.compose ?? []).map((c) => c.composeId))
    .filter((ref) => !serviceIds || serviceIds.has(ref.id));
  return Promise.all(
    refs.map(async ({ id, ...scope }) => {
      const observedAt = Date.now();
      const d = await request<RawComposeDetail>(
        `compose.one?composeId=${encodeURIComponent(id)}`
      );
      checkServiceDetail("compose", id, scope, d);
      return rememberFilledInVariables({
        ...scope,
        pendingChanges: await workspacePendingChanges("compose", id, { ...d }, observedAt),
        kind: "compose",
        serverId: d.serverId,
        id,
        name: d.name ?? id,
        description: d.description ?? null,
        appName: d.appName ?? "",
        status: d.composeStatus ?? "idle",
        sourceType: d.sourceType ?? null,
        autoDeploy: d.autoDeploy ?? false,
        watchPaths: d.watchPaths ?? [],
        triggerType: d.triggerType ?? null,
        dockerImage: null,
        env: workspaceEnvironment(d.env),
        createdAt: d.createdAt ?? null,
        cpuLimit: null,
        memoryLimit: null,
        replicas: null,
        composeFile: d.composeFile ?? null,
        composeType: d.composeType ?? null,
        domains: mapDomains(d.domains, d.serverId),
        deployments: mapDeployments(d.deployments, d),
        mounts: mapMountTypes(d.mounts),
      } satisfies ComposeService, d);
    })
  );
}

function checkCreatedCompose(created: { composeId: string; environmentId?: unknown }, environmentId: string) {
  const id = created?.composeId;
  if (typeof id !== "string" || !/^[\w-]{1,256}$/.test(id) || Object.hasOwn(Object.prototype, id) ||
      (created.environmentId !== undefined && created.environmentId !== environmentId)) {
    throw new Error("Could not verify the new Compose service. Refresh the workspace before retrying.");
  }
}

/** Create a raw docker-compose stack and seed its file. Returns the new id. */
export async function createCompose(
  name: string,
  environmentId: string,
  composeFile = STARTER_COMPOSE,
  options?: { description: string; isolatedDeployment: boolean },
): Promise<string> {
  const created = await request<{ composeId: string }>("compose.create", {
    method: "POST",
    body: { name, environmentId },
  });
  checkCreatedCompose(created, environmentId);
  await request("compose.update", {
    method: "POST",
    body: { composeId: created.composeId, sourceType: "raw", composeFile, ...options },
  });
  return created.composeId;
}

export async function updateComposeFile(id: string, composeFile: string): Promise<void> {
  await requireServiceOwnership("compose", id);
  await request("compose.update", { method: "POST", body: { composeId: id, composeFile } });
}

/**
 * Replace a compose stack's environment variables (raw "KEY=value" block).
 * `env` is not part of `compose.update`'s input schema — it has a dedicated
 * `compose.saveEnvironment` procedure (mirrors application/database env saves).
 */
export async function saveComposeEnvironment(id: string, env: string, loaded?: string): Promise<string> {
  // Hold the same outer lock as AI wiring across the read, merge and write.
  return withApplicationPortLock(id, async () => {
    const current = loaded !== undefined || env.includes("${{switchyard-ai-saved:")
      ? await getServiceEnvironment("compose", id) : "";
    const next = mergeEditorSource(loaded, current, env);
    await request("compose.saveEnvironment", {
      method: "POST",
      body: { composeId: id, env: next },
    });
    return next;
  });
}

export async function composeAction(id: string, action: Action): Promise<void> {
  // compose uses delete instead of remove.
  const proc = action === "remove" ? "delete" : action;
  await request(`compose.${proc}`, { method: "POST", body: { composeId: id } });
}

// --- backups (S3 destinations + scheduled database backups) -----------------
//
// Dokploy models offsite backups in two layers:
//   1. S3 "destinations" — org-wide bucket credentials (`destination.*`).
//   2. per-database "backups" — a cron schedule + prefix pointed at a
//      destination, plus a manual "run now" and a restore.
//
// Everything here rides the same OpenAPI REST layer (`/api/<procedure>`,
// plain JSON) as the rest of this file — EXCEPT restore. Dokploy exposes
// restore ONLY as a tRPC *subscription* (`backup.restoreBackupWithLogs`, with
// its OpenAPI mapping explicitly disabled); see restoreBackup() below.
//
// Backups apply to the four dumpable engines only — Dokploy's `databaseType`
// enum has no `redis` (Redis is not backed up this way).

export type BackupEngine = Exclude<Engine, "redis">;

/** Dokploy's per-engine "manual backup" procedure names (note the casing). */
const MANUAL_BACKUP_PROC: Record<BackupEngine, string> = {
  postgres: "manualBackupPostgres",
  mysql: "manualBackupMySql",
  mariadb: "manualBackupMariadb",
  mongo: "manualBackupMongo",
};

export interface S3Destination {
  destinationId: string;
  name: string;
  provider: string | null;
  bucket: string;
  region: string;
  endpoint: string;
}

interface RawDestination {
  destinationId: string;
  name: string;
  provider?: string | null;
  bucket?: string;
  region?: string;
  endpoint?: string;
}

/** List the org's configured S3 destinations (credentials omitted). */
export async function listDestinations(): Promise<S3Destination[]> {
  const raw = await request<RawDestination[]>("destination.all");
  return (raw ?? []).map((d) => ({
    destinationId: d.destinationId,
    name: d.name,
    provider: d.provider ?? null,
    bucket: d.bucket ?? "",
    region: d.region ?? "",
    endpoint: d.endpoint ?? "",
  }));
}

export interface CreateDestinationInput {
  name: string;
  /** S3 access key id. Entered by the operator; passed straight to Dokploy. */
  accessKey: string;
  /** S3 secret access key. Never logged or returned to the client. */
  secretAccessKey: string;
  bucket: string;
  region: string;
  endpoint: string;
  provider?: string;
}

function destinationBody(input: CreateDestinationInput): Record<string, unknown> {
  return {
    name: input.name,
    provider: input.provider ?? "",
    accessKey: input.accessKey,
    secretAccessKey: input.secretAccessKey,
    bucket: input.bucket,
    region: input.region,
    endpoint: input.endpoint,
    additionalFlags: [],
  };
}

/** Dry-run a destination's credentials without persisting it. */
export async function testDestination(input: CreateDestinationInput): Promise<void> {
  await request("destination.testConnection", { method: "POST", body: destinationBody(input) });
}

/** Persist a new S3 destination for the org. */
export async function createDestination(input: CreateDestinationInput): Promise<void> {
  await request("destination.create", { method: "POST", body: destinationBody(input) });
}

export async function removeDestination(destinationId: string): Promise<void> {
  await request("destination.remove", { method: "POST", body: { destinationId } });
}

export interface DatabaseBackup {
  backupId: string;
  schedule: string;
  enabled: boolean;
  /** The database name this backup dumps. */
  database: string;
  /** S3 key prefix the dumps are written under. */
  prefix: string;
  keepLatestCount: number | null;
  destinationId: string;
  destinationName: string | null;
}

interface RawBackup {
  backupId: string;
  schedule: string;
  enabled?: boolean | null;
  database: string;
  prefix: string;
  keepLatestCount?: number | null;
  destinationId: string;
  destination?: { name?: string } | null;
}
interface RawDbWithBackups {
  backups?: RawBackup[];
}

/** List a database's configured backups (read from its `<engine>.one` detail). */
export async function listDatabaseBackups(
  engine: BackupEngine,
  id: string
): Promise<DatabaseBackup[]> {
  const detail = await request<RawDbWithBackups>(
    `${engine}.one?${idKey(engine)}=${encodeURIComponent(id)}`
  );
  return (detail.backups ?? []).map((b) => ({
    backupId: b.backupId,
    schedule: b.schedule,
    enabled: b.enabled ?? false,
    database: b.database,
    prefix: b.prefix,
    keepLatestCount: b.keepLatestCount ?? null,
    destinationId: b.destinationId,
    destinationName: b.destination?.name ?? null,
  }));
}

export interface CreateBackupInput {
  engine: BackupEngine;
  databaseId: string;
  destinationId: string;
  /** Database name to dump. */
  database: string;
  /** Cron expression. */
  schedule: string;
  /** S3 key prefix. */
  prefix: string;
  enabled: boolean;
  keepLatestCount?: number | null;
}

/** Create a scheduled backup for a database. */
export async function createDatabaseBackup(input: CreateBackupInput): Promise<void> {
  await request("backup.create", {
    method: "POST",
    body: {
      [idKey(input.engine)]: input.databaseId,
      // For these four engines the `databaseType` enum equals the engine name.
      databaseType: input.engine,
      backupType: "database",
      destinationId: input.destinationId,
      database: input.database,
      schedule: input.schedule,
      prefix: input.prefix,
      enabled: input.enabled,
      keepLatestCount: input.keepLatestCount ?? undefined,
    },
  });
}

export interface UpdateBackupInput {
  backupId: string;
  engine: BackupEngine;
  destinationId: string;
  database: string;
  schedule: string;
  prefix: string;
  enabled: boolean;
  keepLatestCount?: number | null;
}

/** Update an existing backup (used e.g. to toggle `enabled` or change schedule). */
export async function updateDatabaseBackup(input: UpdateBackupInput): Promise<void> {
  // `apiUpdateBackup` marks every picked field required, including the nullable
  // `serviceName`/`metadata` (compose-only) — send explicit nulls for those.
  await request("backup.update", {
    method: "POST",
    body: {
      backupId: input.backupId,
      databaseType: input.engine,
      destinationId: input.destinationId,
      database: input.database,
      schedule: input.schedule,
      prefix: input.prefix,
      enabled: input.enabled,
      keepLatestCount: input.keepLatestCount ?? 0,
      serviceName: null,
      metadata: null,
    },
  });
}

export async function removeDatabaseBackup(backupId: string): Promise<void> {
  await request("backup.remove", { method: "POST", body: { backupId } });
}

/** Trigger an immediate ("back up now") run of a configured backup. */
export async function runDatabaseBackup(engine: BackupEngine, backupId: string): Promise<void> {
  await request(`backup.${MANUAL_BACKUP_PROC[engine]}`, {
    method: "POST",
    body: { backupId },
  });
}

export interface BackupFile {
  path: string;
  name: string;
  size: number;
  isDir: boolean;
}

interface RawRcloneFile {
  Path: string;
  Name: string;
  Size: number;
  IsDir: boolean;
}

/** List objects in a destination's bucket (for picking a file to restore). */
export async function listBackupFiles(
  destinationId: string,
  search = ""
): Promise<BackupFile[]> {
  const raw = await request<RawRcloneFile[]>(
    `backup.listBackupFiles?destinationId=${encodeURIComponent(destinationId)}&search=${encodeURIComponent(search)}`
  );
  return (raw ?? []).map((f) => ({
    path: f.Path,
    name: f.Name,
    size: f.Size,
    isDir: f.IsDir,
  }));
}

export interface RestoreBackupInput {
  engine: BackupEngine;
  /** Id of the database to restore INTO. */
  databaseId: string;
  /** Target database name to restore into. */
  databaseName: string;
  /** S3 object path (from listBackupFiles) to restore from. */
  backupFile: string;
  destinationId: string;
  metadata?: Record<string, unknown>;
}

/**
 * Restore a backup into a database.
 *
 * IMPORTANT: Dokploy exposes restore ONLY as a tRPC *subscription*
 * (`backup.restoreBackupWithLogs`) whose OpenAPI/REST mapping is explicitly
 * disabled — there is no plain REST mutation. Dokploy's own UI drives it over a
 * WebSocket (`/drawer-logs`, superjson-encoded). To avoid adding a WebSocket
 * client, we consume the SAME procedure over tRPC v11's SSE transport on the
 * standard `/api/trpc` handler, reusing this BFF's cookie auth, and read the
 * stream to completion (the restore executes server-side as we drain it). The
 * subscription generator prepends `Error: ...` to the log stream on failure,
 * which we surface. This path is unverified against a live Dokploy; if the SSE
 * transport is rejected, a `ws` client against `/drawer-logs` is the fallback.
 */
export async function restoreBackup(input: RestoreBackupInput): Promise<void> {
  return withBackupErrors(() => restoreBackupWithLogs(input));
}

async function restoreBackupWithLogs(input: RestoreBackupInput): Promise<void> {
  const payload = {
    databaseId: input.databaseId,
    databaseType: input.engine,
    backupType: "database",
    databaseName: input.databaseName,
    backupFile: input.backupFile,
    destinationId: input.destinationId,
    ...(input.metadata ? { metadata: input.metadata } : {}),
  };
  // tRPC applies superjson to subscription inputs; for this all-plain payload
  // the superjson envelope is simply `{ json: payload }` (no `meta`).
  const inputParam = encodeURIComponent(JSON.stringify({ json: payload }));
  const url = `${BASE}/api/trpc/backup.restoreBackupWithLogs?input=${inputParam}`;
  const res = await fetch(url, {
    method: "GET",
    headers: { Accept: "text/event-stream", Origin: workingOrigin, Cookie: await userCookie() },
    redirect: "error",
    cache: "no-store",
  });
  if (res.status === 401) {
    await requestDokploy("user.get"); // Leads to the sign-in page if the session has ended.
    throw new Error(NOT_ALLOWED);
  }
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Dokploy restore failed (${res.status}): ${body}`);
  }
  // Drain the stream to EOF — the subscription closes when the restore finishes.
  const text = await res.text();
  const err = text.match(/Error:\s*([^"\\\n]+)/);
  if (err) throw new Error(text);
}

// --- templates (one-click catalog) ------------------------------------------

/**
 * A catalog entry from Dokploy's open-source template library (Plausible, n8n,
 * Postgres+app bundles, ...). Each template is a bundled docker-compose stack.
 * Shape mirrors Dokploy's `compose.templates` result (its template meta.json),
 * except `logo` is resolved to a full URL (see listTemplates).
 */
export interface DokployTemplate {
  id: string;
  name: string;
  description: string;
  version: string;
  /** Absolute logo URL, or "" when the template has none. */
  logo: string;
  tags: string[];
  links: { github: string; website?: string; docs?: string };
}

// Base for template assets. meta.json lists each `logo` as a bare filename
// (e.g. "logo.png"); the real asset lives at <base>/blueprints/<id>/<logo>.
// Matches Dokploy's default template source (`compose.templates` baseUrl).
const TEMPLATE_BASE = "https://templates.dokploy.com";

/**
 * List the available one-click templates via Dokploy's `compose.templates`.
 * Dokploy fetches this list from its templates repo (templates.dokploy.com) at
 * request time, so this needs outbound internet from the Dokploy host; Dokploy
 * returns an empty array when that upstream fetch fails.
 *
 * `logo` comes back as a bare filename, so we resolve it to the absolute
 * blueprint asset URL here (a relative src would 404 against the dashboard's
 * own origin — the cause of blank catalog icons).
 */
export async function listTemplates(): Promise<DokployTemplate[]> {
  const raw = await request<DokployTemplate[]>("compose.templates");
  return (raw ?? []).map((t) => ({ ...t, logo: resolveTemplateLogo(t.id, t.logo) }));
}

/** Turn a template's bare `logo` filename into an absolute URL (or "" if none). */
function resolveTemplateLogo(id: string, logo: string | null | undefined): string {
  const name = (logo ?? "").trim();
  if (!name) return "";
  if (/^https?:\/\//i.test(name)) return name; // already absolute — leave it
  return `${TEMPLATE_BASE}/blueprints/${encodeURIComponent(id)}/${name}`;
}

/**
 * Provision a catalog template into an environment. Dokploy's
 * `compose.deployTemplate` creates a compose stack from the template's bundled
 * docker-compose + generated env (and any mounts/domains) but does not start
 * it, so callers deploy the returned compose id separately. Returns the new
 * compose service id.
 */
export async function deployTemplate(
  templateId: string,
  environmentId: string,
  reviewedProjectId?: string,
): Promise<string> {
  const created = await request<{ composeId: string }>("compose.deployTemplate", {
    method: "POST",
    body: { id: templateId, environmentId },
  });
  checkCreatedCompose(created, environmentId);
  let reviewedDetail: { composeFile?: string | null } | undefined;
  if (reviewedProjectId !== undefined) {
    // A template approval cannot be used to update a pre-existing stack or
    // a resource outside the reviewed environment, even on a bad RPC reply.
    const id = created?.composeId;
    const existing = requestSession.getStore()?.tree.some((p) =>
      p.environments.some((env) => env.compose?.some((s) => s.composeId === id)));
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id) || existing !== false) {
      throw new Error("Cannot verify created service.");
    }
    const detail = await request<{ composeId: string; environmentId: string; projectId?: string; composeFile?: string | null }>(
      `compose.one?composeId=${encodeURIComponent(id)}`
    );
    if (detail?.composeId !== id || detail.environmentId !== environmentId
      || (detail.projectId !== undefined && detail.projectId !== reviewedProjectId)) {
      throw Object.assign(new Error("Cannot verify created service."), { status: 403 });
    }
    reviewedDetail = detail;
  }
  // Templates default to isolatedDeployment:true, which puts every service on a
  // per-stack network only — never dokploy-network, where Traefik lives. Any
  // domain attached to the stack then 404s (correct labels, unreachable
  // backend). Verified live: flipping this before the first deploy joins the
  // stack to dokploy-network and label routing works.
  await request("compose.update", {
    method: "POST",
    body: { composeId: created.composeId, isolatedDeployment: false },
  });
  // Keep database data out of ../files host binds (= /etc/dokploy/..., which
  // on Docker Desktop lives inside the VM and dies with VM resets): rewrite
  // known data-dir binds to named volumes before the first deploy. Best-effort
  // — a template the rewriter doesn't recognize deploys unchanged.
  try {
    const detail = reviewedDetail ?? await request<{ composeFile?: string | null }>(
      `compose.one?composeId=${encodeURIComponent(created.composeId)}`
    );
    const rewrite = rewriteDataBindsToVolumes(detail.composeFile ?? "");
    if (rewrite.error) console.warn("[templates]", rewrite.error);
    if (rewrite.rewritten.length > 0) {
      await request("compose.update", {
        method: "POST",
        body: { composeId: created.composeId, composeFile: rewrite.compose },
      });
    }
  } catch (error) {
    if (reviewedDetail) throw error;
    // Non-fatal: the stack still deploys with the template's stock binds.
  }
  return created.composeId;
}

// --- unified service listing ------------------------------------------------

type ServiceNotesTarget =
  | Pick<Application | ComposeService, "kind" | "id">
  | Pick<Database, "kind" | "id" | "engine">;

/**
 * Dokploy v0.30.10 accepts description on application.update, compose.update,
 * and every database engine's update schema. This metadata needs no redeploy.
 */
export async function updateServiceNotes(
  service: ServiceNotesTarget,
  description: string
): Promise<void> {
  const type = service.kind === "database" ? service.engine : service.kind;
  await request(`${type}.update`, {
    method: "POST",
    body: { [`${type}Id`]: service.id, description },
  });
}

/**
 * Everything the workspace page needs, from a single `project.all` fetch:
 * services of all kinds (enriched with per-service detail) plus the
 * project/environment tree.
 */
/** Without a link or a PORT, the port of an image that's on this machine is the best guess. */
async function suggestImagePorts(services: Service[]): Promise<void> {
  await Promise.all(services.map(async (service) => {
    if (service.kind !== "application" || service.sourceType !== "docker" || !service.dockerImage) return;
    if (service.serverId !== null || service.domains.length) return;
    const exposedPorts = await readLocalImagePorts(service.dockerImage);
    if (exposedPorts) service.suggestedDomainPort = resolveAppPort({ env: service.env, image: service.dockerImage, exposedPorts });
  }));
}

export async function loadWorkspace({ includeRuntime = true, serviceIds, scope }: {
  includeRuntime?: boolean;
  serviceIds?: readonly string[];
  scope?: { projectId: string; environmentId?: string };
} = {}): Promise<{
  services: Service[];
  projects: ProjectNode[];
}> {
  // Narrow the caller's authorized tree before any per-service RPC or runtime lookup.
  const visible = await rawTree();
  const tree = scope ? visible.filter((p) => p.projectId === scope.projectId).map((p) => ({
    ...p, environments: p.environments.filter((e) =>
      scope.environmentId === undefined || e.environmentId === scope.environmentId),
  })) : visible;
  if (scope) checkContextTree(tree);
  const selected = serviceIds ? new Set(serviceIds) : undefined;
  const [databases, applications, compose] = await Promise.all([
    listDatabases(tree, selected),
    listApplications(tree, selected),
    listCompose(tree, selected),
  ]);
  const services = [...databases, ...applications, ...compose].sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  await markLocalRoutes(services);
  // Compose uses local containers; Swarm uses manager-wide replica summaries.
  // Runtime lookup is best-effort and never substitutes for user authorization.
  if (!includeRuntime || services.length === 0) return { services, projects: projectsFromTree(tree) };
  try {
    const [{ runtime, observedAt }] = await Promise.all([
      listRuntimeStates().then((runtime) => ({ runtime, observedAt: Date.now() })),
      scope ? undefined : suggestImagePorts(services),
    ]);
    for (const s of services) {
      if (s.serverId !== null || !s.appName) continue;
      const stack = s.kind === "compose" && s.composeType === "stack";
      if (s.kind === "compose" && !stack) {
        s.runtime = deriveComposeRuntime(runtime.compose.get(s.appName) ?? []);
      } else {
        const states = (stack ? runtime.compose : runtime.swarm).get(s.appName) ?? [];
        const summaries = stack ? runtime.stackReplicas : runtime.swarmReplicas;
        const replicas = summaries?.get(s.appName);
        const absent = summaries && !summaries.has(s.appName);
        // A worker's local absence cannot prove that the service is stopped.
        // Keep the deploy fallback when manager truth is unavailable.
        if (replicas || absent || states.includes("running")) {
          s.runtime = deriveSwarmRuntime(absent ? [] : states, replicas);
        }
      }
      if (s.runtime) s.runtimeObservedAt = observedAt;
    }
  } catch {
    // dockerode unavailable in this deployment — leave runtime undefined.
  }
  return { services, projects: projectsFromTree(tree) };
}

async function verifiedProjectTree(cookie: string, signal?: AbortSignal) {
  const tree = await fetchDokploy<RawProject[]>(cookie, "project.all", { signal });
  // Invalid upstream responses must never become an authorization success.
  if (!Array.isArray(tree) || tree.some((p) => !p || !Array.isArray(p.environments))) {
    throw new Error("Workspace unavailable.");
  }
  return tree;
}

/** Decrypt first, then validate with Dokploy using this request's own cookie. */
export async function verifySessionForRequest(request: Request, signal?: AbortSignal) {
  const session = sessionFromRequest(request);
  if (!session) throw Object.assign(new Error("Not signed in."), { status: 401 });
  return { session, tree: await verifiedProjectTree(session.dokployCookie, signal) };
}

/** Some Dokploy versions omit organization fields. Enforce every supplied
 * binding before applying a membership role to the project tree. */
export function matchesActiveOrganization(
  member: { activeOrganizationId?: unknown; organizationId?: unknown } | null,
  tree: RawProject[],
): boolean {
  const org = member?.activeOrganizationId ?? member?.organizationId;
  if (org !== undefined && (typeof org !== "string" || !CONTEXT_ID.test(org))) return false;
  if (member?.activeOrganizationId !== undefined && member.activeOrganizationId !== org) return false;
  if (member?.organizationId !== undefined && member.organizationId !== org) return false;
  return tree.every((project) => project.organizationId === undefined || project.organizationId === org);
}

async function readMembership(cookie: string) {
  try {
    return await fetchDokploy<{
      role?: string; userId?: string; organizationId?: string; activeOrganizationId?: string;
    } | null>(cookie, "user.get");
  } catch (error) {
    if (!error || typeof error !== "object" || !("status" in error) || error.status !== 401) throw error;
    // Dokploy can use 401 for a denied procedure. Recheck the same caller
    // before reporting expiry. A missing role always denies access.
    await verifiedProjectTree(cookie);
    throw Object.assign(new Error("Cannot verify active membership."), { status: 403 });
  }
}

/** Same caller as project.all, including outside a Server Action context. */
export async function roleForSession({ session, tree }: VerifiedSession): Promise<unknown> {
  const member = await readMembership(session.dokployCookie);
  if (!matchesActiveOrganization(member, tree)) return undefined;
  return member?.role;
}

/** Resolve the active membership with exactly the cookie checked by project.all. */
export async function membershipForRequest(request: Request) {
  const principal = await verifySessionForRequest(request);
  const member = await readMembership(principal.session.dokployCookie);
  if (!member || !matchesActiveOrganization(member, principal.tree)) {
    throw Object.assign(new Error("Cannot verify active membership."), { status: 403 });
  }
  const { role, userId, organizationId } = member;
  return { principal, role, userId, organizationId };
}

export class ReplayScopeTooLarge extends Error {}

/**
 * A replay follows the services in one visible environment. Recheck membership
 * and locality with the request's own session, even on a warm app-name cache.
 * Details also establish the current app name, so historical rows from a
 * different deployment target cannot be selected by reusing its service ID.
 */
export async function replayIdentitiesForRequest(
  request: Request, projectId: string, environmentId: string, signal: AbortSignal,
): Promise<ReplayIdentity[]> {
  signal.throwIfAborted();
  const { session, tree } = await verifySessionForRequest(request, signal);
  const denied = () => Object.assign(new Error("Access denied."), { status: 403 });
  const projects = tree.filter((p) => p.projectId === projectId);
  if (projects.length !== 1) throw denied();
  const environments = projects[0].environments.filter((e) => e.environmentId === environmentId);
  if (environments.length !== 1) throw denied();
  const [environment] = environments;
  if (environment.projectId !== undefined && environment.projectId !== projectId) throw denied();

  const scope = { projectId, environmentId };
  const kinds = ["application", "compose", ...ENGINES] as const;
  const refs: { kind: MountServiceType; id: string }[] = [];
  const ids = new Set<string>();
  for (const kind of kinds) {
    const entries = environment[kind === "application" ? "applications" : kind] ?? [];
    if (!Array.isArray(entries)) throw new Error("Invalid workspace response.");
    if (refs.length + entries.length > REPLAY_SERVICE_LIMIT) throw new ReplayScopeTooLarge();
    for (const entry of entries) {
      const id = (entry as Record<string, unknown>)?.[`${kind}Id`];
      // IDs on the canvas are unqualified. A collision cannot safely be
      // associated with one of two different kinds in the history response.
      if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id) || ids.has(id)) throw denied();
      checkServiceDetail(kind, id, scope, entry);
      ids.add(id);
      refs.push({ kind, id });
    }
  }

  // A service moving between environments may appear twice. Do not attach
  // its old recording to a new owner even when .one omits scope columns.
  for (const project of tree) {
    for (const sibling of project.environments) {
      if (sibling === environment) continue;
      if (sibling.environmentId === environmentId) throw denied();
      for (const kind of kinds) {
        const entries = sibling[kind === "application" ? "applications" : kind] ?? [];
        if (!Array.isArray(entries)) throw new Error("Invalid workspace response.");
        if (entries.some((entry) => ids.has((entry as Record<string, string>)?.[`${kind}Id`]))) throw denied();
      }
    }
  }

  const result: ReplayIdentity[] = [];
  const concurrency = 4;
  for (let i = 0; i < refs.length; i += concurrency) {
    signal.throwIfAborted();
    const batch = await Promise.all(refs.slice(i, i + concurrency).map(async ({ kind, id }) => {
      const key = `${kind}Id`;
      const detail = await fetchDokploy<Record<string, unknown>>(
        session.dokployCookie, `${kind}.one?${key}=${encodeURIComponent(id)}`, { signal },
      ).catch((error) => {
        // A deletion or transfer between project.all and .one invalidates this scope.
        if (error?.status === 404) throw denied();
        throw error;
      });
      if (detail?.[key] !== id) throw denied();
      checkServiceDetail(kind, id, scope, detail);
      const { appName, serverId } = detail;
      if (serverId !== null || typeof appName !== "string" || !appName.trim()) return null;
      return { projectId, environmentId, kind, id, appName };
    }));
    for (const identity of batch) if (identity) result.push(identity);
  }
  return result;
}

// Cache name resolution, never authorization. At most 500 session/service pairs
// across the process; keys contain a SHA-256 digest, never a session token.
const appNameResolutions = new Map<string, { name: string; expires: number }>();
const APP_NAME_TTL_MS = 30_000;
const APP_NAME_CACHE_LIMIT = 500;

/** Bounded scan (at most 500 entries); logout clears only this backend session. */
function clearSessionAppNames(dokployCookie: string): void {
  const prefix = `${createHash("sha256").update(dokployCookie).digest("hex")}:`;
  for (const key of appNameResolutions.keys()) {
    if (key.startsWith(prefix)) appNameResolutions.delete(key);
  }
}

/**
 * Authenticate against a fresh project.all on EVERY request, before consulting
 * the name cache. Only IDs in that fresh tree can use a cached name, so removal
 * or transfer revokes access immediately. No Docker/store access happens here.
 */
export async function knownAppNamesForRequest(
  request: Request, options: { app?: string; requireEditor?: boolean } = {},
): Promise<Set<string>> {
  const principal = await verifySessionForRequest(request);
  if (options.requireEditor && !canEditWorkspace(await roleForSession(principal))) {
    throw Object.assign(new Error("Access denied."), { status: 403 });
  }
  const { session, tree } = principal;
  const masks = new Map<string, string[]>();
  const sessionHash = createHash("sha256").update(session.dokployCookie).digest("hex");
  const now = Date.now();
  for (const [key, entry] of appNameResolutions) {
    if (entry.expires <= now) appNameResolutions.delete(key);
  }
  const types = ["application", "compose", ...ENGINES] as const;
  const names = await Promise.all(types.flatMap((type) => {
    const refs = collectIds(tree, (env) => {
      const entries = env[type === "application" ? "applications" : type] ?? [];
      return (entries as unknown as Record<string, string>[]).map((entry) => entry[`${type}Id`]);
    });
    return refs.map(async ({ id, ...scope }) => {
      const key = `${sessionHash}:${JSON.stringify([scope.projectId, scope.environmentId, type, id])}`;
      const cached = appNameResolutions.get(key);
      // Revalidate the selected target even on a hit. A service can move to
      // another server or rotate credentials during the name cache's TTL.
      if (cached && cached.name !== options.app) {
        // Map insertion order implements LRU eviction.
        appNameResolutions.delete(key);
        appNameResolutions.set(key, cached);
        return cached.name;
      }
      appNameResolutions.delete(key);
      const detail = await fetchDokploy<ContextDetail & { appName?: string; serverId?: unknown }>(
        session.dokployCookie, `${type}.one?${type}Id=${encodeURIComponent(id)}`);
      checkServiceDetail(type, id, scope, detail);
      if (detail.serverId !== null) return "";
      const name = typeof detail.appName === "string" ? detail.appName : "";
      if (name && name === options.app) {
        const secrets = secretFragments([
          ...storedLogSecrets(detail, text => Object.entries(variableValues(text))),
          ...variableSecrets(detail.buildSecrets),
          ...composeSecrets(detail.composeFile).filter(value => value.length >= 8),
          ...[detail.password, detail.rootPassword, detail.refreshToken].filter((v): v is string => !!v),
          session.dokployCookie, ...session.dokployCookie.split(";").map(pair => pair.slice(pair.indexOf("=") + 1)),
        ]);
        masks.set(name, [...secrets]);
      }
      // A missing name may belong to an incomplete service; retry next time.
      if (name) {
        appNameResolutions.delete(key);
        while (appNameResolutions.size >= APP_NAME_CACHE_LIMIT) {
          appNameResolutions.delete(appNameResolutions.keys().next().value!);
        }
        appNameResolutions.set(key, { name, expires: Date.now() + APP_NAME_TTL_MS });
      }
      return name;
    });
  }));
  const allowed = new Set<string>();
  const seen = new Set<string>();
  for (const name of names) {
    if (!name) continue;
    if (seen.has(name)) allowed.delete(name);
    else allowed.add(name);
    seen.add(name);
  }
  requestMasks.set(allowed, masks);
  return allowed;
}

// Only the request that owns the grant can retrieve the selected service's
// masks. The global name cache never stores credentials or detail objects.
const requestMasks = new WeakMap<Set<string>, Map<string, string[]>>();
export function knownAppSecrets(allowed: Set<string>, app: string): string[] {
  return allowed.has(app) ? requestMasks.get(allowed)?.get(app) ?? [] : [];
}

// ============================================================================
// Notifications (added for observability alerts — see lib/collector.ts).
//
// Switchyard does not stand up its own notification infra: it reuses whatever
// channel the operator already configured in Dokploy. `notification.all`
// returns each channel with its nested provider config (webhook URL / token),
// and we deliver an alert by POSTing to that same webhook. The `test*`
// procedures only send a fixed "Hi, From Dokploy" message, so they can't carry
// a crash-loop payload — hence the direct webhook post.
// (Confirmed against Dokploy's notification router: `notification.all` includes
//  { slack, telegram, discord, custom, mattermost, lark, teams, ... }.)
// ============================================================================

interface SlackConfig { webhookUrl: string; channel?: string | null }
interface DiscordConfig { webhookUrl: string }
interface TelegramConfig { botToken: string; chatId: string; messageThreadId?: string | null }
interface WebhookConfig { webhookUrl: string; channel?: string | null; username?: string | null }
interface CustomConfig { endpoint: string; headers?: unknown }

export interface DokployNotification {
  notificationId: string;
  name: string;
  notificationType?: string;
  slack?: SlackConfig | null;
  discord?: DiscordConfig | null;
  telegram?: TelegramConfig | null;
  mattermost?: WebhookConfig | null;
  lark?: WebhookConfig | null;
  teams?: WebhookConfig | null;
  custom?: CustomConfig | null;
}

/** All notification channels configured in Dokploy for the active org. */
export async function listNotifications(): Promise<DokployNotification[]> {
  return request<DokployNotification[]>("notification.all");
}

/** Parse Dokploy custom-webhook headers (stored as JSON string, array, or map). */
function customHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = { "Content-Type": "application/json" };
  let val = raw;
  if (typeof val === "string") {
    try {
      val = JSON.parse(val);
    } catch {
      return out;
    }
  }
  if (Array.isArray(val)) {
    for (const h of val as { name?: string; value?: string }[]) {
      if (h?.name) out[h.name] = String(h.value ?? "");
    }
  } else if (val && typeof val === "object") {
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) out[k] = String(v);
  }
  return out;
}

async function postJson(url: string, body: unknown, headers?: Record<string, string>): Promise<void> {
  const { status } = await publicRequest(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (status < 200 || status >= 300) throw new Error("Webhook delivery failed.");
}

/** Deliver `text` to one configured channel. Returns the channel type used. */
async function deliver(n: DokployNotification, text: string): Promise<string> {
  if (n.slack?.webhookUrl) {
    await postJson(n.slack.webhookUrl, { text, channel: n.slack.channel ?? undefined });
    return "slack";
  }
  if (n.discord?.webhookUrl) {
    await postJson(n.discord.webhookUrl, { content: text });
    return "discord";
  }
  if (n.telegram?.botToken && n.telegram.chatId) {
    await postJson(`https://api.telegram.org/bot${n.telegram.botToken}/sendMessage`, {
      chat_id: n.telegram.chatId,
      text,
      message_thread_id: n.telegram.messageThreadId ?? undefined,
    });
    return "telegram";
  }
  if (n.mattermost?.webhookUrl) {
    await postJson(n.mattermost.webhookUrl, {
      text,
      channel: n.mattermost.channel ?? undefined,
      username: n.mattermost.username ?? undefined,
    });
    return "mattermost";
  }
  if (n.lark?.webhookUrl) {
    await postJson(n.lark.webhookUrl, { msg_type: "text", content: { text } });
    return "lark";
  }
  if (n.teams?.webhookUrl) {
    await postJson(n.teams.webhookUrl, { text });
    return "teams";
  }
  if (n.custom?.endpoint) {
    await postJson(n.custom.endpoint, { title: "Switchyard alert", message: text, text }, customHeaders(n.custom.headers));
    return "custom";
  }
  throw new Error(`notification "${n.name}" has no webhook-deliverable channel`);
}

export type NotifyResult =
  | { sent: true; channel: string; name: string }
  | { sent: false; reason: string };

/**
 * Send `text` through a Dokploy-configured channel. `selector` (name or id)
 * picks a specific channel; otherwise the first webhook-deliverable one is used.
 */
export async function notifyThroughDokploy(text: string, selector?: string): Promise<NotifyResult> {
  let all: DokployNotification[];
  try {
    all = await listNotifications();
  } catch {
    return { sent: false, reason: "Could not list Dokploy notifications." };
  }
  if (all.length === 0) return { sent: false, reason: "no Dokploy notification channels configured" };

  const wanted = selector?.trim().toLowerCase();
  const ordered = wanted
    ? all.filter((n) => n.name.toLowerCase() === wanted || n.notificationId === selector)
    : all;
  if (ordered.length === 0) return { sent: false, reason: `no Dokploy channel matches "${selector}"` };

  for (const n of ordered) {
    try {
      const channel = await deliver(n, text);
      return { sent: true, channel, name: n.name };
    } catch {
      // Try the next configured channel without echoing credentials or URLs.
    }
  }
  return { sent: false, reason: "Webhook delivery failed." };
}
