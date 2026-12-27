/**
 * Self-contained client for the Dokploy API.
 *
 * This MCP server is a separate process from the Next.js dashboard, so it can't
 * import `dashboard/src/lib/dokploy.ts`. Instead it mirrors that module's call
 * patterns (deliberate, minimal duplication): sign in with admin creds, cache
 * the session cookie, send `Origin` for better-auth's CSRF check, and retry
 * once on a 401. Behavior therefore matches what the dashboard does.
 *
 * Credentials come from env — the same names the dashboard uses:
 *   DOKPLOY_URL, DOKPLOY_ORIGIN (optional), DOKPLOY_EMAIL, DOKPLOY_PASSWORD.
 */

import { isIPv4 } from "node:net";
import { defaultEnvironmentId } from "./blueprint/index.js";
import { storedLogSecrets } from "./blueprint/log-secret-policy.js";
import { variableValues } from "./blueprint/shared-variables.js";
import { ToolError } from "./errors.js";
import { readContextLogs, scaleService } from "./docker.js";
import { CONTEXT_ID, MAX_CONTEXT_SERVICES, projectContext, serviceState, type ContextDetail, type ContextService } from "../dist/context/context-graph/project.js";
import { readRuntimes, readRuntimeMetrics, unavailableRuntime, type RuntimeSnapshot, type RuntimeTarget } from "./runtime.js";
import { readDiagnostics, restartService } from "./operations.js";
import { composeSecrets, variableSecrets } from "../dist/context/context-graph/secret-fragments.js";
import { contextRedactor, serverSecrets } from "../dist/context/context-graph/redact.js";
import type { ContextGraphOptions } from "../dist/context/context-graph/types.js";

const BASE = (process.env.DOKPLOY_URL ?? "http://localhost:3000").replace(/\/+$/, "");
// Only allow cleartext credentials over loopback or Dokploy's service DNS.
// Validate lazily so offline blueprint planning never requires an endpoint.
function loginOrigin(): string {
  try {
    const base = new URL(BASE);
    const origin = new URL(process.env.DOKPLOY_ORIGIN || BASE);
    const local = ["localhost", "localhost.", "[::1]", "dokploy"].includes(base.hostname) ||
      (isIPv4(base.hostname) && base.hostname.startsWith("127."));
    if ((base.protocol !== "https:" && !local) || [base, origin].some((url) =>
      !["http:", "https:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href))) {
      throw new Error();
    }
    return origin.origin;
  } catch {
    throw new ToolError("Check DOKPLOY_URL and DOKPLOY_ORIGIN. Use HTTPS for remote Dokploy and omit credentials, query and fragment.");
  }
}
const EMAIL = process.env.DOKPLOY_EMAIL ?? "";
const PASSWORD = process.env.DOKPLOY_PASSWORD ?? "";

export const ENGINES = ["postgres", "mysql", "mariadb", "mongo", "redis"] as const;
export type Engine = (typeof ENGINES)[number];

/** The id query/body key each engine uses, e.g. postgres -> postgresId. */
const idKey = (engine: Engine) => `${engine}Id` as const;

/** Lifecycle actions shared by every service kind. */
export const ACTIONS = ["deploy", "start", "stop", "remove"] as const;
export type Action = (typeof ACTIONS)[number];

export type ServiceKind = "database" | "application" | "compose";

/** Compact view of a deployable service — enough for MCP callers to act on. */
export interface ServiceSummary {
  kind: ServiceKind;
  id: string;
  name: string;
  appName: string;
  status: string;
  /** Present only for databases. */
  engine?: Engine;
  projectId: string;
  projectName: string;
  environmentId: string;
  environmentName: string;
  /** Raw env block ("KEY=value\n..."), used by manage_env. */
  env: string | null;
  serverId?: string | null;
}

export interface EnvironmentNode {
  environmentId: string;
  name: string;
}
export interface ProjectNode {
  projectId: string;
  name: string;
  environments: EnvironmentNode[];
}

// --- session handling -------------------------------------------------------

let cookieCache: string | null = null;
let signingIn: Promise<string> | null = null;

function assertConfigured(): void {
  if (!EMAIL || !PASSWORD) {
    throw new ToolError(
      "Dokploy credentials are not set. Provide DOKPLOY_EMAIL and DOKPLOY_PASSWORD " +
        "(and DOKPLOY_URL if not http://localhost:3000) in the MCP server env."
    );
  }
}

// Never forward a login body, session cookie or deployment data to a redirect.
// Fetch exceptions and error bodies can contain credentials or response data.
async function fetchDokploy(path: string, init: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`${BASE}/api/${path}`, { signal: AbortSignal.timeout(30_000), ...init, redirect: "error" });
  } catch {
    throw new ToolError("Cannot reach Dokploy. Check that the configured URL works without redirects.");
  }
  if (!res.ok || path === "auth/sign-in/email") void res.body?.cancel().catch(() => {});
  return res;
}

async function signIn(): Promise<string> {
  assertConfigured();
  const ask = () => fetchDokploy("auth/sign-in/email", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: loginOrigin() },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000), // All tools wait for this answer.
  });
  let res = await ask();
  // Dokploy allows three sign-ins in ten seconds, for all people together.
  const seconds = Number(res.headers.get("x-retry-after")) || 10;
  if (res.status === 429 && seconds > 0 && seconds <= 15) {
    await new Promise((resolve) => setTimeout(resolve, (seconds + 1) * 1000));
    res = await ask();
  }
  if (!res.ok) {
    throw new ToolError(`Dokploy sign-in failed (${res.status}).`);
  }
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) throw new ToolError("Dokploy sign-in returned no session cookie");
  const cookies = setCookie.split(/,(?=\s*[^\s=;,]+=)/).map((c) => c.split(";")[0]!.trim())
    .filter((pair) => /^[^=\s;,]+=[^;\r\n]+$/.test(pair));
  if (!cookies.length) throw new ToolError("Dokploy sign-in returned no usable session cookie.");
  if (cookies.some((c) => /^[^=]*two_factor=./.test(c))) {
    throw new ToolError("This account uses two-factor sign-in in Dokploy, which Switchyard doesn't support yet. Use a compatible account.");
  }
  cookieCache = cookies.join("; ");
  return cookieCache;
}

/** Concurrent tool calls share one sign-in. */
async function getCookie(refused?: string): Promise<string> {
  if (cookieCache && cookieCache !== refused) return cookieCache;
  signingIn ??= signIn().finally(() => { signingIn = null; });
  return signingIn;
}

type ReqInit = { method?: "GET" | "POST"; body?: unknown; delegatedWrite?: () => boolean };

export async function request<T>(path: string, init: ReqInit = {}): Promise<T> {
  const doFetch = async (cookie: string) =>
    fetchDokploy(path, {
      method: init.method ?? "GET",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        Origin: loginOrigin(),
        Cookie: cookie,
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });

  const cookie = await getCookie();
  if (init.delegatedWrite && init.delegatedWrite() !== true) scopeDenied();
  let res = await doFetch(cookie);
  if (res.status === 401 && !init.delegatedWrite) res = await doFetch(await getCookie(cookie));
  const procedure = path.split("?")[0];
  if (!res.ok) throw new ToolError(`Dokploy ${procedure} failed (${res.status}).`);
  try {
    // Bound the decoded body, including chunked and compressed responses.
    if (!res.body) return null as T;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 8 * 1024 * 1024) {
          void reader.cancel().catch(() => {});
          throw new Error();
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return (bytes ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null) as T;
  } catch {
    // JSON.parse errors can include an excerpt of the original response.
    throw new ToolError(`Could not read the Dokploy ${procedure} response.`);
  }
}

/** Cheapest end-to-end probe: sign in (if needed) and list projects. */
export async function ping(): Promise<void> {
  await request("project.all");
}

// --- project tree -----------------------------------------------------------

interface RawEnvironment {
  environmentId: string;
  projectId?: string;
  project?: { projectId?: string } | null;
  name: string;
  env?: string | null;
  isDefault?: boolean;
  postgres?: { postgresId: string }[];
  mysql?: { mysqlId: string }[];
  mariadb?: { mariadbId: string }[];
  mongo?: { mongoId: string }[];
  redis?: { redisId: string }[];
  applications?: { applicationId: string }[];
  compose?: { composeId: string }[];
}
interface RawProject {
  runtimeOwners?: Map<string, string | null>;
  unverifiedSelectors?: boolean;
  projectId: string;
  name: string;
  env?: string | null;
  environments: RawEnvironment[];
}

export type ScopeFilter = {
  projectId: string;
  environmentId?: string;
  runtime?: boolean;
  /** Populated only by the host. Never deserialize this from tool arguments. */
  selectors?: () => Promise<ReadonlyMap<string, string> | undefined>;
};

export function allowsRuntime(scope?: ScopeFilter) {
  return !scope || scope.runtime === true;
}

function scopeDenied(): never {
  throw new ToolError("Resource unavailable in this scope.");
}

/** Scope is a server-side grant, never a filter supplied by a tool caller. */
async function rawTree(scope?: ScopeFilter): Promise<RawProject[]> {
  const projects = await request<RawProject[]>("project.all");
  if (!Array.isArray(projects) || projects.some((p) =>
    typeof p?.projectId !== "string" || !p.projectId.trim() || typeof p.name !== "string" ||
    !Array.isArray(p.environments) || p.environments.some((e) =>
      typeof e?.environmentId !== "string" || !e.environmentId.trim() || typeof e.name !== "string" ||
      [e.projectId, e.project?.projectId].some((id) => id !== undefined && id !== p.projectId)))) {
    throw new ToolError("Dokploy returned invalid project metadata.");
  }
  const environments = projects.flatMap((project) => project.environments);
  if (new Set(projects.map((p) => p.projectId)).size !== projects.length ||
      new Set(environments.map((e) => e.environmentId)).size !== environments.length) {
    throw new ToolError("Dokploy returned ambiguous project metadata.");
  }
  // Match the exact current membership against the host's independent
  // inventory. A delegate can never cause detail reads outside its grant.
  const refs = serviceRefs(projects);
  const needsIndex = scope?.runtime && refs.some(ref => !ref.listedAppName);
  const selectors = needsIndex ? await scope.selectors?.() : undefined;
  const owners = new Map<string, string | null>();
  let unresolved = false;
  for (const ref of refs) {
    const name = ref.listedAppName ?? selectors?.get(selectorKey(ref));
    if (name) owners.set(name, owners.has(name) ? null : ref.id);
    else unresolved = true;
  }
  for (const p of projects) {
    p.runtimeOwners = owners;
    p.unverifiedSelectors = !!scope?.runtime && unresolved;
  }
  if (scope === undefined) return projects;

  const project = projects.find((p) => p.projectId === scope.projectId);
  const selected = project?.environments.filter((e) =>
    scope.environmentId === undefined || e.environmentId === scope.environmentId);
  if (!project || !selected || (scope.environmentId !== undefined && !selected.length) ||
      !CONTEXT_ID.test(project.projectId) || selected.some((e) => !CONTEXT_ID.test(e.environmentId))) scopeDenied();

  // The service ID is unqualified in a tool call. Check for a second owner
  // (including a different resource kind) before discarding hidden branches.
  const ids = new Set<string>();
  for (const { id } of refs) {
    if (ids.has(id)) scopeDenied();
    ids.add(id);
  }
  return [{ ...project, environments: selected }];
}

function selectorKey(ref: ReturnType<typeof serviceRefs>[number]) {
  return JSON.stringify([ref.projectId, ref.environmentId, ref.kind, ref.engine, ref.id]);
}

/** Owner-side refresh for versions where project.all omits appName. The
 * index retains only the binding and selector. Never cache a detail payload. */
export async function readSelectorIndex() {
  const start = performance.now();
  const refs = serviceRefs(await rawTree());
  const missing = refs.filter(ref => !ref.listedAppName);
  if (missing.length > MAX_CONTEXT_SERVICES) scopeDenied();
  const index = new Map<string, string>();
  for (let i = 0; i < missing.length; i += 8) {
    if (performance.now() - start > 15_000) scopeDenied();
    await Promise.all(missing.slice(i, i + 8).map(async ref => {
      const type = ref.kind === "database" ? ref.engine! : ref.kind;
      const d = await detail(type, ref.id, ref, true);
      if (d.appName) index.set(selectorKey(ref), d.appName);
    }));
  }
  return index;
}

function selectorConflicts(tree: RawProject[], service: ServiceSummary, listedAppName?: string, scoped = false) {
  const owner = tree[0]?.runtimeOwners?.get(service.appName);
  return tree[0]?.unverifiedSelectors || (listedAppName !== undefined && listedAppName !== service.appName) ||
    ((scoped || owner !== undefined) && owner !== service.id);
}

type Scope = Pick<
  ServiceSummary,
  "projectId" | "projectName" | "environmentId" | "environmentName"
>;

function checkBinding(value: ContextDetail, scope: ScopeFilter) {
  const env = value.environment;
  const invalid = (v: unknown) => v != null && (typeof v !== "object" || Array.isArray(v));
  if (invalid(env) || invalid(env?.project) ||
      [value.environmentId, env?.environmentId].some((e) => e !== undefined && e !== scope.environmentId) ||
      [value.projectId, env?.projectId, env?.project?.projectId].some((p) => p !== undefined && p !== scope.projectId)) {
    throw new ToolError("Dokploy returned a different service or scope.");
  }
}

function serviceRefs(tree: RawProject[]) {
  const out: (Scope & { id: string; kind: ServiceKind; engine?: Engine; listedAppName?: string })[] = [];
  for (const p of tree) {
    for (const env of p.environments) {
      const scope = {
        projectId: p.projectId, projectName: p.name,
        environmentId: env.environmentId, environmentName: env.name,
      };
      for (const type of [...ENGINES, "application", "compose"] as const) {
        const rows: RawDetail[] = env[type === "application" ? "applications" : type] ?? [];
        if (!Array.isArray(rows)) scopeDenied();
        for (const row of rows) {
          const id = resourceId(row?.[`${type}Id`]);
          checkBinding(row, scope);
          if (row.appName !== undefined && typeof row.appName !== "string") scopeDenied();
          out.push(type === "application" || type === "compose"
            ? { ...scope, id, kind: type, listedAppName: row.appName }
            : { ...scope, id, kind: "database", engine: type, listedAppName: row.appName });
        }
      }
    }
  }
  return out;
}

/** Dokploy returns environments in no fixed order. Like the dashboard, start with the project's default one. */
function sortEnvironments(environments: RawEnvironment[]): RawEnvironment[] {
  const rank = ({ isDefault, name }: RawEnvironment) => ((isDefault ?? name === "production") ? 0 : 1);
  return [...environments].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, undefined, { numeric: true }));
}

export async function listProjects(scope?: ScopeFilter, { inspect = false } = {}): Promise<ProjectNode[]> {
  const tree = await rawTree(scope);
  const projects: ProjectNode[] = [];
  for (const p of tree) {
    // project.all can omit environment variables. Resolve only the granted
    // environments before masking labels. Local viewers inspect one project
    // at a time with the same ownership checks and concurrency limit.
    const binding = scope ?? (inspect ? { projectId: p.projectId } : undefined);
    if (binding && p.environments.filter(e => e.env === undefined).length > MAX_CONTEXT_SERVICES) scopeDenied();
    const variables = binding
      ? await mapDetails(p.environments, binding, (e) => environmentVariables(p.projectId, e, binding))
      : p.environments.map((e) => e.env);
    const secrets = [...sessionSecrets(), ...serverSecrets(), ...variableSecrets(p.env),
      ...variables.flatMap(variableSecrets)];
    const mask = contextRedactor(secrets, true);
    const label = (value: string) => mask(value).replace(/[\n<>\x60]/g, " ").slice(0, 128);
    if ([p.projectId, ...p.environments.map(e => e.environmentId)].some(id => mask(id) !== id)) scopeDenied();
    projects.push({
      projectId: p.projectId,
      name: label(p.name),
      environments: sortEnvironments(p.environments).map((e) => ({
        environmentId: e.environmentId,
        name: label(e.name),
      })),
    });
  }
  return projects;
}

// A malformed response must not become a tool payload or be used as
// a selector for a subsequent write.
function resourceId(value: unknown): string {
  if (typeof value !== "string" || !/^[\w-]{1,256}$/.test(value) || Object.hasOwn(Object.prototype, value)) {
    throw new ToolError("Dokploy returned an invalid resource ID. Check the dashboard before retrying.");
  }
  return value;
}

function createdId(record: Record<string, unknown>, key: string, environmentId: string): string {
  const id = resourceId(record?.[key]);
  if (record.environmentId !== undefined && record.environmentId !== environmentId) {
    throw new ToolError("Dokploy returned a different environment. Check the dashboard before retrying.");
  }
  return id;
}

export async function createProject(name: string): Promise<string> {
  const created = await request<{ projectId: string }>("project.create", {
    method: "POST",
    body: { name },
  });
  return resourceId(created?.projectId);
}

/** Resolve a target environment, creating a default project if none exist. */
export async function resolveTargetEnv(environmentId?: string): Promise<string> {
  let projects = await rawTree();
  if (environmentId === undefined && projects.length === 0) {
    const id = await createProject("My Project");
    projects = (await rawTree()).filter((project) => project.projectId === id);
  }
  const target = environmentId === undefined
    ? projects.length === 1 && defaultEnvironmentId(projects[0]!.environments)
    : defaultEnvironmentId(projects.flatMap((p) => p.environments), environmentId);
  if (!target) throw new ToolError("Choose one existing environmentId from list_projects.");
  return target;
}

// --- detail shapes ----------------------------------------------------------

interface RawDetail extends ContextDetail {
  name?: string;
  appName?: string;
  applicationStatus?: string;
  composeStatus?: string;
  composeType?: string | null;
  deployments?: ContextService["deployments"];
  domains?: ContextService["domains"];
  dockerImage?: string | null;
  sourceType?: string | null;
  createEnvFile?: boolean | null;
  serverId?: string | null;
  replicas?: number | null;
}

// Metadata is forwarded to clients. Fail closed on nested response data,
// even when it is under an otherwise public field.
async function detail(type: Engine | "application" | "compose", id: string, scope?: Scope, delegated = false): Promise<RawDetail> {
  const key = `${type}Id` as const;
  const value = await request<RawDetail>(`${type}.one?${key}=${encodeURIComponent(id)}`);
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      [value.name, value.appName, value.applicationStatus, value.composeStatus, value.composeType, value.env, value.serverId]
        .some((field) => field != null && typeof field !== "string")) {
    throw new ToolError("Dokploy returned invalid service metadata.");
  }
  if (scope) checkBinding(value, scope);
  if (value[key] !== undefined && value[key] !== id) {
    throw new ToolError("Dokploy returned a different service or scope.");
  }
  // A service may have moved since project.all. Require positive evidence
  // from .one before returning data or authorizing a delegated operation.
  if (delegated) {
    if (value[key] !== id || !scope ||
        (value.environmentId ?? value.environment?.environmentId) !== scope.environmentId) scopeDenied();
    // Never attribute another service's domain or deployment to this owner.
    for (const rows of [value.domains, value.deployments]) {
      if (rows == null) continue;
      if (!Array.isArray(rows)) scopeDenied();
      for (const row of rows) {
        if (!row || typeof row !== "object" || Array.isArray(row)) scopeDenied();
        const child = row as ContextDetail;
        checkBinding(child, scope);
        for (const parent of ["application", "compose", ...ENGINES] as const) {
          const owner = child[`${parent}Id`];
          if (owner != null && (parent !== type || owner !== id)) scopeDenied();
        }
      }
    }
  }
  return value;
}

/** appName + name for a freshly created service, so callers can wire up logs. */
export interface ServiceRef {
  id: string;
  kind: ServiceKind;
  name: string;
  appName: string;
  engine?: Engine;
}

// --- unified service listing ------------------------------------------------

/**
 * Enumerate every service across the workspace, enriched with per-service
 * detail (an N+1 fan-out, same as the dashboard's loadWorkspace).
 * Includes raw env for manage_env; discovery responses must project metadata only.
 */
export async function listServices(scope?: ScopeFilter): Promise<ServiceSummary[]> {
  return (await servicesIn(await rawTree(scope), { scope })).map(({ service }) => service);
}

/** A single delegated request must not fan out hundreds of owner RPCs. */
async function mapDetails<T, R>(items: T[], scope: ScopeFilter | undefined, read: (item: T) => Promise<R>) {
  if (!scope) return Promise.all(items.map(read));
  const result: R[] = [];
  for (let i = 0; i < items.length; i += 8) {
    result.push(...await Promise.all(items.slice(i, i + 8).map(read)));
  }
  return result;
}

async function servicesIn(tree: RawProject[], options: { scope?: ScopeFilter; forContext?: boolean; id?: string } = {}) {
  const refs = serviceRefs(tree).filter((ref) => options.id === undefined || ref.id === options.id);
  if (options.forContext || options.scope) {
    const ids = refs.map((ref) => ref.id);
    if (ids.length > MAX_CONTEXT_SERVICES || new Set(ids).size !== ids.length
      || ids.some((id) => !CONTEXT_ID.test(id))) {
      throw new Error("Cannot verify context services.");
    }
  }

  const records = await mapDetails(refs, options.scope, async ({ listedAppName, ...ref }) => {
    const d = await detail(ref.kind === "database" ? ref.engine! : ref.kind, ref.id, ref, !!options.scope);
    const service: ServiceSummary = {
      ...ref, name: d.name ?? ref.id, appName: d.appName ?? "",
      status: (ref.kind === "compose" ? d.composeStatus : d.applicationStatus) ??
        (options.scope || options.forContext ? "unknown" : "idle"),
      env: d.env ?? null, serverId: d.serverId,
    };
    const conflict = selectorConflicts(tree, service, listedAppName, options.scope?.runtime);
    return { service, detail: d, conflict };
  });
  return records.sort((a, b) => a.service.name.localeCompare(b.service.name));
}

function sessionSecrets() {
  const cookie = cookieCache ?? "";
  return [PASSWORD, cookie, ...cookie.split(";").map((pair) => pair.slice(pair.indexOf("=") + 1).trim())];
}

type ServiceRecord = { service: ServiceSummary; detail: RawDetail; conflict: boolean };

/** Never use a caller-supplied name, a redacted label, or a partial .one
 * response as Docker authority, even in a local owner session. */
function runtimeTarget({ service: s, detail: d, conflict }: ServiceRecord): RuntimeTarget | undefined {
  if (conflict) return;
  const type = s.kind === "database" ? s.engine! : s.kind;
  if (d[`${type}Id`] !== s.id || (d.environmentId ?? d.environment?.environmentId) !== s.environmentId ||
      s.serverId !== null || !s.appName || !CONTEXT_ID.test(s.id)) return;
  return { id: s.id, kind: s.kind, appName: s.appName, serverId: s.serverId, composeType: d.composeType };
}

function observe(records: ServiceRecord[]) {
  return readRuntimes(records.flatMap(record => runtimeTarget(record) ?? []));
}

export async function ownerServices() {
  const records = await servicesIn(await rawTree());
  const runtimes = await observe(records);
  return records.map(({ service }) => {
    const { health, status } = serviceState({ ...service, runtime: runtimes.get(service.id) });
    return { ...service, status, runtimeHealth: health };
  });
}

/** Scope before fetching detail. Dashboard-only pending metadata stays unavailable. */
export async function getProjectContextGraph(options: ContextGraphOptions, scope?: ScopeFilter) {
  if (scope !== undefined) {
    if (options.includeLogs || options.projectId !== scope.projectId ||
        (scope.environmentId !== undefined && options.environmentId !== undefined &&
          options.environmentId !== scope.environmentId)) scopeDenied();
    options = { projectId: scope.projectId, environmentId: scope.environmentId ?? options.environmentId };
  }
  return contextGraph(await rawTree(scope), options, scope);
}

/** Use the same credential masking and field allowlist as the project graph. */
export async function getServiceContext(query: string, scope?: ScopeFilter) {
  const tree = await rawTree(scope);
  const record = await recordIn(tree, query, scope);
  const { projectId, environmentId } = record.service;
  return contextGraph(tree, { projectId, environmentId }, scope, { records: [record] });
}

/** The restricted catalog uses the same masks, identity checks and status
 * vocabulary as inspection. Never pass raw service detail to the caller. */
export async function inspectServices(scope?: ScopeFilter) {
  const summaries = [];
  const tree = await rawTree(scope);
  const batches: ServiceRecord[][] = [];
  for (const project of tree) batches.push(await servicesIn([project], { scope, forContext: true }));
  const observations = allowsRuntime(scope) ? await observe(batches.flat()) : new Map<string, RuntimeSnapshot>();
  for (const [index, project] of tree.entries()) {
    const projectId = project.projectId;
    const graph = await contextGraph([project], { projectId, environmentId: scope?.environmentId }, scope,
      { records: batches[index]!, observations });
    for (const { serviceId, name, appName, kind, status, health, engine, environmentId } of graph.services) {
      summaries.push({ id: serviceId, name, appName, kind, status, runtimeHealth: health, engine, projectId, environmentId });
    }
  }
  return summaries;
}

async function environmentVariables(projectId: string, env: RawEnvironment, scope?: ScopeFilter) {
  const detail = env.env === undefined
    ? await request<RawEnvironment>(`environment.one?environmentId=${encodeURIComponent(env.environmentId)}`)
    : env;
  if (scope && detail !== env && (detail.environmentId !== env.environmentId ||
      (detail.projectId ?? detail.project?.projectId) !== projectId)) scopeDenied();
  if ((detail.environmentId !== undefined && detail.environmentId !== env.environmentId)
    || [detail.projectId, detail.project?.projectId].some((id) => id !== undefined && id !== projectId)
    || (detail.env != null && typeof detail.env !== "string")) {
    throw new Error("Cannot verify environment.");
  }
  return detail.env ?? "";
}

async function contextGraph(tree: RawProject[], options: ContextGraphOptions, scope?: ScopeFilter,
  batch?: { records: ServiceRecord[]; observations?: Map<string, RuntimeSnapshot> }) {
  const { projectId, environmentId } = options;
  const projects = tree.filter((item) => item.projectId === projectId);
  const project = projects.length === 1 ? projects[0] : undefined;
  const environments = project?.environments.filter((e) => environmentId === undefined || e.environmentId === environmentId);
  if (!project || !environments || (environmentId !== undefined && !environments.length)
    || environments.length > MAX_CONTEXT_SERVICES
    || new Set(environments.map((e) => e.environmentId)).size !== environments.length
    || environments.some((e) => typeof e.environmentId !== "string" || !CONTEXT_ID.test(e.environmentId)
      || (e.projectId !== undefined && e.projectId !== projectId))) {
    throw new Error("Unknown project or environment.");
  }
  const shared = new Map(await mapDetails(environments, scope, async (env) => {
    const environment = await environmentVariables(projectId, env, scope);
    return [env.environmentId, { project: project.env ?? "", environment }] as const;
  }));
  const records = batch?.records ?? await servicesIn([{ ...project, environments }], { forContext: true, scope });
  const observations = batch?.observations ?? (allowsRuntime(scope) ? await observe(records) : undefined);
  return projectContext(options, {
    secrets: sessionSecrets(), shared, readLogs: scope ? undefined : readContextLogs,
    services: records.map(({ service, detail }) => ({
      ...service, detail, runtime: observations?.get(service.id), sourceType: detail.sourceType,
      status: (service.kind === "compose" ? detail.composeStatus : detail.applicationStatus) ?? "unknown",
      secrets: () => composeSecrets(detail.composeFile),
      domains: detail.domains, deployments: detail.deployments, dockerImage: detail.dockerImage,
    })),
  });
}

async function recordIn(tree: RawProject[], query: string, scope?: ScopeFilter) {
  if (scope || serviceRefs(tree).some((ref) => ref.id === query)) {
    if (scope && (typeof query !== "string" || !CONTEXT_ID.test(query))) scopeDenied();
    const records = await servicesIn(tree, { scope, id: query });
    if (records.length !== 1) scopeDenied();
    return records[0]!;
  }
  const records = await servicesIn(tree);
  const service = selectService(records.map((r) => r.service), query);
  return records.find((r) => r.service === service)!;
}

/** Never serialize this internal record. Only the owner can resolve names. */
export async function serviceRecord(query: string, scope?: ScopeFilter) {
  return recordIn(await rawTree(scope), query, scope);
}

export async function findService(query: string, scope?: ScopeFilter): Promise<ServiceSummary> {
  return (await serviceRecord(query, scope)).service;
}

async function dockerRecord(id: string, scope?: ScopeFilter) {
  if (!allowsRuntime(scope) || !CONTEXT_ID.test(id)) scopeDenied();
  const tree = await rawTree(scope);
  const refs = serviceRefs(tree);
  if (refs.filter(ref => ref.id === id).length !== 1) scopeDenied();
  if (!scope && refs.some(ref => !ref.listedAppName)) {
    // Owner requests have no grant index. Resolve local aliases as we do
    // for owner log reads before allowing direct access to a container.
    const records = await servicesIn(tree, { forContext: true });
    const record = records.find(r => r.service.id === id)!;
    const duplicate = records.some(r => r !== record && r.service.appName === record.service.appName);
    return { service: record.service, target: duplicate ? undefined : runtimeTarget(record) };
  }
  const record = await recordIn(tree, id, scope);
  return { service: record.service, target: runtimeTarget(record) };
}

export async function getRuntime(id: string, scope?: ScopeFilter) {
  const { service, target } = await dockerRecord(id, scope);
  const snapshot = (target && (await readRuntimes([target])).get(id)) ?? unavailableRuntime();
  const metrics = target && snapshot.running ? await readRuntimeMetrics(target) : null;
  return {
    serviceId: id, projectId: service.projectId, environmentId: service.environmentId, ...snapshot,
    metrics: metrics?.sampledContainers === snapshot.running ? metrics : null,
  };
}

export async function getDiagnostics(id: string, scope?: ScopeFilter) {
  const { target } = await dockerRecord(id, scope);
  if (!target) scopeDenied();
  return { serviceId: id, ...await readDiagnostics(target) };
}

export async function restartById(id: string, scope?: ScopeFilter, active?: () => boolean) {
  if (scope && (!active || active() !== true)) scopeDenied();
  const { service, target } = await dockerRecord(id, scope);
  if (!target) scopeDenied();
  const result = await restartService(target, async () => {
    const fresh = await dockerRecord(id, scope);
    if (!fresh.target || fresh.service.projectId !== service.projectId ||
        fresh.service.environmentId !== service.environmentId || fresh.service.engine !== service.engine ||
        fresh.target.kind !== target.kind || fresh.target.appName !== target.appName ||
        fresh.target.composeType !== target.composeType) return false;
    // A service could have moved while fetching .one.
    const tree = await rawTree(scope);
    const refs = serviceRefs(tree).filter(ref => ref.id === id);
    return refs.length === 1 && refs[0]!.kind === service.kind && refs[0]!.engine === service.engine &&
      !selectorConflicts(tree, service, refs[0]!.listedAppName, !!scope) &&
      refs[0]!.projectId === service.projectId && refs[0]!.environmentId === service.environmentId;
  }, active);
  return { ok: true, service: id, kind: service.kind, action: "restart", ...result };
}

/** A globally unique local app name is the only safe Docker selector. Keep the
 * selected detail private and prepare its credential masks only for log reads. */
export async function findLocalService(query: string) {
  const records = await servicesIn(await rawTree());
  const services = records.map(({ service }) => service);
  const service = selectService(services, query);
  if (service.serverId !== null || !service.appName ||
      services.some((other) => other !== service && other.appName === service.appName)) {
    throw new ToolError("Local Docker access is unavailable for remote or unverified services.");
  }
  const d = records.find((item) => item.service === service)!.detail;
  return {
    service,
    logSecrets: () => [
      ...sessionSecrets(), ...storedLogSecrets(d, (text) => Object.entries(variableValues(text))),
      ...variableSecrets(d.buildSecrets), ...composeSecrets(d.composeFile),
      d.password ?? "", d.rootPassword ?? "", d.refreshToken ?? "",
    ],
  };
}

function selectService(services: ServiceSummary[], query: string): ServiceSummary {
  const q = query.trim().toLowerCase();
  const exactId = services.filter((s) => s.id === query);
  const exactAppName = services.filter((s) => s.appName.toLowerCase() === q);
  const exactName = services.filter((s) => s.name.toLowerCase() === q);
  const matches = [exactId, exactAppName, exactName].find((matches) => matches.length > 0) ?? [];
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new ToolError(
      `The query matches multiple services:\n` +
        matches.map((s) =>
          `- ${s.name} (project: ${s.projectName}, environment: ${s.environmentName}, id: ${s.id}, appName: ${s.appName})`
        ).join("\n") +
        "\nPass the id or appName to select a service."
    );
  }
  throw new ToolError(`No service matches. Use list_services to see what exists.`);
}

// --- lifecycle --------------------------------------------------------------

/** Delegate only start/stop by ID. In particular an application start never
 * calls Docker by appName, which could identify a different owner's service. */
export async function scopedServiceAction(
  scope: ScopeFilter, serviceId: string, action: "start" | "stop", stillAllowed: () => boolean = () => true,
) {
  if (!scope || typeof stillAllowed !== "function" || (action !== "start" && action !== "stop")) scopeDenied();
  const service = await findService(serviceId, scope);
  // Check for moves or a changed resource kind during .one.
  const current = serviceRefs(await rawTree(scope)).find((ref) => ref.id === service.id);
  if (!current || current.kind !== service.kind || current.engine !== service.engine ||
      current.environmentId !== service.environmentId) scopeDenied();
  const type = service.kind === "database" ? service.engine! : service.kind;
  // A replacement session needs a new authorization check. Never replay.
  await request(`${type}.${action}`, {
    method: "POST", body: { [`${type}Id`]: service.id }, delegatedWrite: stillAllowed,
  });
  return service;
}

export async function databaseAction(engine: Engine, id: string, action: Action): Promise<void> {
  await request(`${engine}.${action}`, { method: "POST", body: { [idKey(engine)]: id } });
}
export async function applicationAction(id: string, action: Action): Promise<void> {
  // Like compose, applications use delete instead of remove.
  const proc = action === "remove" ? "delete" : action;
  await request(`application.${proc}`, { method: "POST", body: { applicationId: id } });
  if (action === "start") await startAllCopies(id);
}

/** Dokploy starts an app with one copy, even if its settings ask for more. */
async function startAllCopies(id: string): Promise<void> {
  try {
    const { appName, serverId, replicas } = await detail("application", id);
    if (appName && serverId === null && replicas && Number.isSafeInteger(replicas) && replicas > 1) await scaleService(appName, replicas);
  } catch {
    // The app runs. The next deployment starts the other copies.
  }
}
export async function composeAction(id: string, action: Action): Promise<void> {
  // compose uses delete instead of remove.
  const proc = action === "remove" ? "delete" : action;
  await request(`compose.${proc}`, { method: "POST", body: { composeId: id } });
}

/** Dispatch a lifecycle action against any resolved service. */
export async function serviceAction(service: ServiceSummary, action: Action): Promise<void> {
  if (service.kind === "database") return databaseAction(service.engine!, service.id, action);
  if (service.kind === "application") return applicationAction(service.id, action);
  return composeAction(service.id, action);
}

// --- applications -----------------------------------------------------------

export async function createApplication(name: string, environmentId: string): Promise<string> {
  const created = await request<{ applicationId: string }>("application.create", {
    method: "POST",
    body: { name, environmentId },
  });
  return createdId(created, "applicationId", environmentId);
}

export async function setAppDockerSource(applicationId: string, dockerImage: string): Promise<void> {
  await request("application.saveDockerProvider", {
    method: "POST",
    body: {
      applicationId,
      dockerImage,
      username: null,
      password: null,
      registryUrl: null,
    },
  });
}

/** Point an application at a public Git repo (Nixpacks build, no OAuth). */
export async function setAppGitSource(
  applicationId: string,
  url: string,
  branch = "main",
  buildPath = "/"
): Promise<void> {
  await request("application.saveGitProvider", {
    method: "POST",
    body: {
      applicationId,
      customGitUrl: url,
      customGitBranch: branch,
      customGitBuildPath: buildPath,
      watchPaths: [],
    },
  });
}

export async function saveApplicationEnvironment(
  id: string,
  env: string,
  settings: { buildArgs?: string; buildSecrets?: string; createEnvFile?: boolean } = {}
): Promise<void> {
  const current = await detail("application", id);
  if ((typeof current.buildArgs !== "string" && current.buildArgs !== null) ||
      (typeof current.buildSecrets !== "string" && current.buildSecrets !== null) ||
      (typeof current.createEnvFile !== "boolean" && current.createEnvFile !== null)) {
    throw new ToolError("Dokploy did not return the current build settings. Nothing was saved.");
  }
  await request("application.saveEnvironment", {
    method: "POST",
    body: {
      applicationId: id,
      env,
      buildArgs: settings.buildArgs ?? current.buildArgs ?? "",
      buildSecrets: settings.buildSecrets ?? current.buildSecrets ?? "",
      createEnvFile: settings.createEnvFile ?? current.createEnvFile ?? false,
    },
  });
}

/** Create a domain (public URL) for an application, with Let's Encrypt HTTPS. */
export async function createDomain(applicationId: string, host: string, port = 80): Promise<void> {
  await request("domain.create", {
    method: "POST",
    body: { applicationId, host, port, https: true, certificateType: "letsencrypt" },
  });
}

/** Create + point + deploy an application from a Docker image. Returns a ref. */
export async function deployImage(
  image: string,
  name: string,
  environmentId: string
): Promise<ServiceRef> {
  const id = await createApplication(name, environmentId);
  await setAppDockerSource(id, image);
  await applicationAction(id, "deploy");
  const d = await detail("application", id);
  return { id, kind: "application", name: d.name ?? name, appName: d.appName ?? "" };
}

/** Create + point + deploy an application from a public Git repo. Returns a ref. */
export async function deployRepo(
  url: string,
  name: string,
  environmentId: string,
  branch = "main"
): Promise<ServiceRef> {
  const id = await createApplication(name, environmentId);
  await setAppGitSource(id, url, branch);
  await applicationAction(id, "deploy");
  const d = await detail("application", id);
  return { id, kind: "application", name: d.name ?? name, appName: d.appName ?? "" };
}

// --- compose ----------------------------------------------------------------

/** Create a raw docker-compose stack, seed its file, deploy. Returns a ref. */
export async function deployCompose(
  name: string,
  environmentId: string,
  composeFile: string
): Promise<ServiceRef> {
  const created = await request<{ composeId: string }>("compose.create", {
    method: "POST",
    body: { name, environmentId },
  });
  const id = createdId(created, "composeId", environmentId);
  await request("compose.update", {
    method: "POST",
    body: { composeId: id, sourceType: "raw", composeFile },
  });
  await composeAction(id, "deploy");
  const d = await detail("compose", id);
  return { id, kind: "compose", name: d.name ?? name, appName: d.appName ?? "" };
}

// --- databases --------------------------------------------------------------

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
  if (engine !== "redis" && engine !== "mongo") body.databaseName = input.databaseName ?? name;
  const created = await request<Record<string, string>>(`${engine}.create`, {
    method: "POST",
    body,
  });
  const id = createdId(created, idKey(engine), environmentId);
  if (id === databasePassword || (databasePassword.length >= 6 && id.includes(databasePassword))) {
    throw new ToolError("Dokploy returned an invalid database ID.");
  }
  return id;
}

/** Replace a database's environment variables (raw "KEY=value" block). */
export async function saveDatabaseEnvironment(
  engine: Engine,
  id: string,
  env: string
): Promise<void> {
  await request(`${engine}.saveEnvironment`, {
    method: "POST",
    body: { [idKey(engine)]: id, env },
  });
}

/** Docker image base + curated latest tag per engine (mirrors dashboard ENGINE_META). */
export const ENGINE_IMAGE: Record<Engine, string> = {
  postgres: "postgres:18",
  mysql: "mysql:8.4",
  mariadb: "mariadb:11",
  mongo: "mongo:8",
  redis: "redis:7",
};
