/** Pure projection shared with the standalone MCP process. No Next, Docker or auth imports. */
import { createHash } from "node:crypto";
import { linkedAppNames, readReferenceEnvironment } from "../reference-environment";
import { buildServiceReferenceGraph, type ReferenceService } from "../service-references";
import type { SharedVariables } from "../shared-variables";
import { isSecretLogKey, urlLogSecrets, type StoredVariables } from "../log-secret-policy";
import { contextRedactor, envShapes, MAX_LOG_SERVICES, sanitizeLogExcerpt, serverSecrets } from "./redact";
import { variableSecrets } from "./secret-fragments";
import type {
  ContextEdge, ContextGraphOptions, DeploymentStatusSummary, PendingChangesSummary,
  ServiceContextNode, UnifiedContextSnapshot,
} from "./types";

export const CONTEXT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const POLICY = "context-v2";
export const MAX_CONTEXT_SERVICES = 256;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

type DetailId = `${NonNullable<ServiceContextNode["engine"]> | "application" | "compose"}Id`;
export interface ContextDetail extends StoredVariables, Partial<Record<DetailId, string>> {
  environmentId?: string;
  projectId?: string;
  environment?: {
    environmentId?: string; projectId?: string; env?: string | null;
    project?: { projectId?: string; env?: string | null } | null;
  } | null;
  dependsOn?: string[];
  dependencies?: string[];
  databasePassword?: string | null;
  databaseRootPassword?: string | null;
  rootPassword?: string | null;
  password?: string | null;
  refreshToken?: string | null;
  customGitUrl?: string | null;
  registryUrl?: string | null;
  webhookUrl?: string | null;
  composeFile?: string | null;
}

/** Only the server-side reader may see the detail and resolved variables. */
export interface ContextService extends ReferenceService {
  kind: ServiceContextNode["kind"];
  engine?: ServiceContextNode["engine"];
  status: string;
  serverId?: string | null;
  runtime?: { health: string; running?: number | null };
  domains?: { host: string }[];
  dockerImage?: string | null;
  sourceType?: string | null;
  deployments?: { status?: string; createdAt?: string; startedAt?: string | null; finishedAt?: string | null }[];
  pendingChanges?: { count?: number; revision?: string; unavailable?: boolean };
  detail?: ContextDetail;
  secrets?: string[] | (() => string[]);
}

export interface ContextLogTail {
  lines: string[];
  secrets?: string[];
  truncated?: boolean;
}

interface ContextInput {
  services: ContextService[];
  shared: Map<string, SharedVariables>;
  secrets?: readonly string[];
  readLogs?: (appName: string) => Promise<ContextLogTail>;
  receiveRedactor?: (redact: (text: string) => string) => void;
}

function timestamp(input?: string | null): string | null {
  if (typeof input !== "string" || input.length > 40 || !/^\d{4}-\d{2}-\d{2}T/.test(input)) return null;
  const time = Date.parse(input);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function status(value?: string): DeploymentStatusSummary["status"] {
  switch (value) {
    case "idle": case "running": case "error": case "cancelled": return value;
    case "failed": return "error";
    case "done": case "success": case "completed": return "completed";
    case "canceled": return "cancelled";
    default: return "unknown";
  }
}

/** An old deployment can finish even when its last container has exited.
 * Require a positive observation for a live success on every discovery path. */
export function serviceState(service: Pick<ContextService, "runtime" | "serverId" | "status">):
  Pick<ServiceContextNode, "status" | "health"> {
  const runtime = service.serverId === null ? service.runtime : undefined;
  const count = runtime?.running;
  let health: ServiceContextNode["health"] = "unavailable";
  // A warming Swarm task can be observed locally before the manager
  // counts it as ready. It cannot establish a successful deployment.
  if (runtime?.health === "checking") health = "checking";
  else if (runtime?.health === "not-running" || count === 0) health = "not-running";
  else if (runtime?.health === "degraded") health = "degraded";
  else if (runtime?.health === "running" && typeof count === "number" && Number.isSafeInteger(count) && count > 0) {
    health = "running";
  }
  const lifecycle = status(service.status);
  return {
    health, status: lifecycle !== "completed" ? lifecycle
      : health === "running" ? "done" : health === "unavailable" ? "unknown" : health,
  };
}

function pendingSummary(value: ContextService["pendingChanges"]): PendingChangesSummary {
  if (value && !value.unavailable && typeof value.count === "number" && Number.isSafeInteger(value.count)
    && value.count >= 0 && typeof value.revision === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.revision)) {
    return { status: "available", count: value.count, revision: value.revision };
  }
  return { status: "unavailable", count: null };
}

function summarize(services: ServiceContextNode[]): PendingChangesSummary {
  let count = 0;
  for (const service of services) {
    if (service.pending.status === "unavailable") return service.pending;
    count += service.pending.count;
    if (!Number.isSafeInteger(count)) return { status: "unavailable", count: null };
  }
  return { status: "available", count, revision: hash(services.map((s) => [s.serviceId, s.pending])) };
}

function projectService(
  service: ContextService, shared: SharedVariables, redact: (text: string) => string,
): ServiceContextNode {
  const image = service.dockerImage;
  const source = service.sourceType;
  if ((service.deployments?.length ?? 0) > 4096 || (service.domains?.length ?? 0) > 256) {
    throw new Error("Service metadata too large.");
  }
  const deployments = (service.deployments ?? []).map((item) => ({
    status: status(item.status),
    createdAt: timestamp(item.createdAt),
    startedAt: timestamp(item.startedAt),
    finishedAt: timestamp(item.finishedAt),
  })).sort((a, b) => compare(b.startedAt ?? b.createdAt ?? "", a.startedAt ?? a.createdAt ?? "")
    || compare(JSON.stringify(a), JSON.stringify(b))).slice(0, 5);

  return {
    trust: "data-only",
    serviceId: service.id,
    kind: service.kind,
    ...(service.engine ? { engine: service.engine } : {}),
    environmentId: service.environmentId,
    name: redact(service.name).replace(/[\n<>\x60]/g, " ").slice(0, 128),
    appName: /^[\w.-]{1,128}$/.test(service.appName) && redact(service.appName) === service.appName ? service.appName : "",
    ...serviceState(service),
    domains: [...new Set((service.domains ?? []).map((d) => d.host)
      .filter((host) => typeof host === "string" && /^[\w.-]{1,253}$/.test(host) && redact(host) === host))].sort(),
    dockerImage: typeof image === "string" && image.length <= 255 && /^[\w./:-]+(?:@sha256:[a-f0-9]{64})?$/.test(image)
      && !image.includes("://") && redact(image) === image ? image : null,
    sourceType: typeof source === "string" && /^(github|gitlab|bitbucket|gitea|azure-devops|git|docker|drop|raw)$/.test(source)
      && redact(source) === source ? source : null,
    deployments,
    envShape: [
      ...envShapes(shared.project, "project", redact),
      ...envShapes(shared.environment, "environment", redact),
      ...envShapes(service.env, "service", redact),
    ],
    pending: pendingSummary(service.pendingChanges),
  };
}

function topology(services: ContextService[]): ContextEdge[] {
  const graph = buildServiceReferenceGraph(services, (s) => linkedAppNames(s.detail?.env ?? ""));
  // No reference expressions, variable names or warning payloads cross this boundary.
  const edges: ContextEdge[] = graph.edges.map(({ source, target, kind }) => ({ source, target, kind }));
  const byId = new Map(services.map((s) => [s.id, s]));
  for (const service of services) {
    const dependencies = service.detail?.dependsOn ?? service.detail?.dependencies;
    if (!Array.isArray(dependencies)) continue;
    for (const target of new Set(dependencies)) {
      if (service.id !== target && byId.get(target)?.environmentId === service.environmentId) {
        edges.push({ source: service.id, target, kind: "dependency" });
      }
    }
  }
  return edges.sort((a, b) => compare(a.source, b.source) || compare(a.target, b.target) || compare(a.kind, b.kind));
}

function settings(service: ContextService) {
  const d = service.detail;
  return [service.env, d?.env, d?.buildArgs, d?.buildSecrets, d?.environment?.env, d?.environment?.project?.env];
}

function serviceSecrets(service: ContextService): string[] {
  const d = service.detail;
  return [
    ...(typeof service.secrets === "function" ? service.secrets() : service.secrets ?? []),
    ...Object.entries(d ?? {}).flatMap(([key, value]) =>
      typeof value === "string" && (isSecretLogKey(key) || /cookie|session/i.test(key)) ? [value] : []),
    ...[d?.customGitUrl, d?.registryUrl, d?.webhookUrl, service.dockerImage].flatMap((url) =>
      url?.includes("://") ? [url, ...urlLogSecrets(url)] : []),
    ...settings(service).flatMap(variableSecrets),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
}

export async function projectContext(
  { projectId, environmentId, includeLogs }: ContextGraphOptions, input: ContextInput,
): Promise<UnifiedContextSnapshot> {
  const scope = { projectId, ...(environmentId === undefined ? {} : { environmentId }) };
  const selected = input.services.filter((s) => s.projectId === projectId
    && (environmentId === undefined || s.environmentId === environmentId))
    .sort((a, b) => compare(a.id, b.id));
  if (selected.length > MAX_CONTEXT_SERVICES || input.shared.size > MAX_CONTEXT_SERVICES) {
    throw new Error("Context scope too large.");
  }
  const shared = [...input.shared.values()].flatMap((s) => [s.environment, s.project]);
  let remaining = 2 * 1024 * 1024;
  for (const text of [...shared, ...selected.flatMap((s) => [...settings(s), s.name, s.appName, s.detail?.composeFile])]) {
    if (text == null) continue;
    if (typeof text !== "string" || text.length > 256 * 1024 || (remaining -= Buffer.byteLength(text)) < 0) {
      throw new Error("Context metadata too large.");
    }
  }
  const ids = new Set<string>();
  for (const service of selected) {
    const type = service.kind === "database" ? service.engine : service.kind;
    const detailId = type && service.detail?.[`${type}Id`];
    const environment = service.detail?.environment;
    if (!type || (service.kind === "database"
        ? !["postgres", "mysql", "mariadb", "mongo", "redis"].includes(type)
        : (type !== "compose" && type !== "application") || service.engine !== undefined)
      || typeof service.id !== "string" || !CONTEXT_ID.test(service.id) || ids.has(service.id)
      || typeof service.name !== "string" || typeof service.appName !== "string"
      || typeof service.environmentId !== "string" || !CONTEXT_ID.test(service.environmentId)
      || !input.shared.has(service.environmentId)
      || (detailId !== undefined && detailId !== service.id)
      || (environment?.environmentId !== undefined && environment.environmentId !== service.environmentId)
      || (environment?.projectId !== undefined && environment.projectId !== projectId)
      || (environment?.project?.projectId !== undefined && environment.project.projectId !== projectId)
      || (service.detail?.projectId !== undefined && service.detail.projectId !== projectId)
      || (service.detail?.environmentId !== undefined && service.detail.environmentId !== service.environmentId)) {
      throw Object.assign(new Error("Cannot verify service scope."), { status: 403 });
    }
    ids.add(service.id);
  }

  const sources = selected.map((s) => ({ ...s, env: readReferenceEnvironment(s.env ?? "", "observe") }));
  const secrets = new Set([
    ...serverSecrets(), ...(input.secrets ?? []), ...sources.flatMap(serviceSecrets),
    ...shared.flatMap(variableSecrets),
  ]);
  const redact = contextRedactor([...secrets]);
  // Identifiers cannot be partially masked without changing authorization or
  // the action target. Reject them instead. Short values such as PORT=0 must
  // not make every unrelated ID containing a zero unusable.
  function verifyIdentifiers(values: readonly string[]) {
    const checkId = contextRedactor(values, true);
    const identifiers = [projectId, ...(environmentId === undefined ? [] : [environmentId]), ...input.shared.keys(), ...ids];
    if (identifiers.some((id) => !CONTEXT_ID.test(id) || checkId(id) !== id)
      || selected.some(({ pendingChanges }) => {
        const pending = pendingSummary(pendingChanges);
        return pending.status === "available" && checkId(pending.revision) !== pending.revision;
      })) {
      throw Object.assign(new Error("Cannot verify context identifiers."), { status: 403 });
    }
  }
  verifyIdentifiers([...secrets]);

  // Build and bound the stable projection before optional Docker access.
  const project = (mask: (text: string) => string) => {
    let budget = 2 * 1024 * 1024;
    return sources.map((s) => {
      const service = projectService(s, input.shared.get(s.environmentId)!, mask);
      if ((budget -= Buffer.byteLength(JSON.stringify(service))) < 0) throw new Error("Context graph too large.");
      return service;
    });
  };
  const baseline = project(redact);
  const edges = topology(sources);
  if (edges.length > 4096) throw new Error("Too many context dependencies.");
  const pendingChanges = summarize(baseline);
  const graphRevision = hash({ scope, services: baseline, edges, pendingChanges, policyRevision: POLICY });

  // Dokploy uses an explicit null for local services. Missing placement
  // metadata cannot authorize inspecting a same-name container on this host.
  const tails = includeLogs && input.readLogs
    ? await Promise.all(selected.filter((s) => s.serverId === null && /^[\w.-]{1,128}$/.test(s.appName)
      && !selected.some((other) => other !== s && other.appName === s.appName))
      .slice(0, MAX_LOG_SERVICES).map(async (s) => {
        try { return { id: s.id, tail: await input.readLogs!(s.appName) }; }
        catch { return null; } // Docker is optional. Never forward its exception.
      })) : [];

  const runtime = tails.flatMap((item) => item?.tail.secrets ?? []);
  if (runtime.length) verifyIdentifiers(runtime);
  const redactLog = runtime.length ? contextRedactor([...secrets, ...runtime]) : redact;
  input.receiveRedactor?.(redactLog);
  const logs = tails.flatMap((item) => {
    if (!item?.tail.lines.length) return [];
    const excerpt = sanitizeLogExcerpt(item.id, item.tail.lines, redactLog);
    if (item.tail.truncated) excerpt.truncated = true;
    return [excerpt];
  });

  // Runtime masks may also cover service metadata. Volatile observations
  // must never change the server's approval revision.
  const services = runtime.length ? project(redactLog) : baseline;
  const sequence = Date.now();
  const cursor = {
    graphRevision, policyRevision: POLICY, sequence, viewId: hash(scope),
    snapshotId: hash([graphRevision, sequence, logs]),
  };
  return { ...cursor, cursor, scope, asOf: new Date(sequence).toISOString(), services, edges, pendingChanges, logs };
}
