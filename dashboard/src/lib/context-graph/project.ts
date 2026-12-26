/** Pure projection shared with the standalone MCP process. No Next, Docker or auth imports. */
import { createHash } from "node:crypto";
import { linkedAppNames, readReferenceEnvironment } from "../reference-environment";
import { buildServiceReferenceGraph, type ReferenceService } from "../service-references";
import { parseVariables, type SharedVariables } from "../shared-variables";
import { urlLogSecrets, type StoredVariables } from "../log-secret-policy";
import { contextRedactor, envShapes, MAX_LOG_SERVICES, sanitizeLogExcerpt } from "./redact";
import type {
  ContextEdge, ContextGraphOptions, DeploymentStatusSummary, PendingChangesSummary,
  ServiceContextNode, UnifiedContextSnapshot,
} from "./types";

export const CONTEXT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const POLICY = "context-v1";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

type DetailId = `${NonNullable<ServiceContextNode["engine"]> | "application" | "compose"}Id`;
export interface ContextDetail extends StoredVariables, Partial<Record<DetailId, string>> {
  environmentId?: string;
  projectId?: string;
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
}

/** Only the server-side reader may see the detail and resolved variables. */
export interface ContextService extends ReferenceService {
  kind: ServiceContextNode["kind"];
  engine?: ServiceContextNode["engine"];
  status: string;
  serverId?: string | null;
  runtime?: { health: string };
  domains?: { host: string }[];
  dockerImage?: string | null;
  sourceType?: string | null;
  deployments?: { status?: string; createdAt?: string; startedAt?: string | null; finishedAt?: string | null }[];
  pendingChanges?: { count?: number; revision?: string; unavailable?: boolean };
  detail?: ContextDetail;
  secrets?: string[];
}

export interface ContextLogTail {
  lines: string[];
  secrets?: string[];
  truncated?: boolean;
}

interface ContextInput {
  services: ContextService[];
  shared: Map<string, SharedVariables>;
  readLogs?: (appName: string) => Promise<ContextLogTail>;
  receiveRedactor?: (redact: (text: string) => string) => void;
}

function timestamp(input?: string | null): string | null {
  if (typeof input !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(input)) return null;
  const time = Date.parse(input);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function status(value?: string): DeploymentStatusSummary["status"] {
  switch (value) {
    case "done": case "idle": case "running": case "error": case "cancelled": return value;
    case "failed": return "error";
    case "success": return "done";
    case "canceled": return "cancelled";
    default: return "unknown";
  }
}

function pendingSummary(value: ContextService["pendingChanges"]): PendingChangesSummary {
  if (value && !value.unavailable && typeof value.count === "number" && Number.isSafeInteger(value.count)
    && value.count >= 0 && typeof value.revision === "string" && /^[a-f0-9-]{36}$/.test(value.revision)) {
    return { status: "available", count: value.count, revision: value.revision };
  }
  return { status: "unavailable", count: null };
}

function summarize(services: ServiceContextNode[]): PendingChangesSummary {
  let count = 0;
  for (const service of services) {
    if (service.pending.status === "unavailable") return service.pending;
    count += service.pending.count;
  }
  return { status: "available", count, revision: hash(services.map((s) => [s.serviceId, s.pending])) };
}

function projectService(
  service: ContextService, shared: SharedVariables, redact: (text: string) => string,
): ServiceContextNode {
  const health = service.runtime?.health;
  const image = service.dockerImage;
  const source = service.sourceType;
  const deployments = (service.deployments ?? []).map((item) => ({
    status: status(item.status),
    createdAt: timestamp(item.createdAt),
    startedAt: timestamp(item.startedAt),
    finishedAt: timestamp(item.finishedAt),
  })).sort((a, b) => compare(b.startedAt ?? b.createdAt ?? "", a.startedAt ?? a.createdAt ?? "")
    || compare(JSON.stringify(a), JSON.stringify(b))).slice(0, 5);

  return {
    serviceId: service.id,
    kind: service.kind,
    ...(service.engine ? { engine: service.engine } : {}),
    environmentId: service.environmentId,
    name: redact(service.name).replace(/[\n\t<>\x60]/g, " ").slice(0, 128),
    appName: /^[\w.-]{1,128}$/.test(service.appName) ? redact(service.appName) : "",
    status: status(service.status),
    health: health === "running" || health === "degraded" || health === "checking" || health === "not-running"
      ? health : "unavailable",
    domains: [...new Set((service.domains ?? []).map((d) => d.host)
      .filter((host) => /^[\w.-]{1,253}$/.test(host) && redact(host) === host))].sort(),
    dockerImage: image && /^[\w./:-]+(?:@sha256:[a-f0-9]{64})?$/.test(image) && image.length <= 255
      && !image.includes("://") && redact(image) === image ? image : null,
    sourceType: source && /^(github|gitlab|bitbucket|gitea|azure-devops|git|docker|drop|raw)$/.test(source) ? source : null,
    deployments,
    envShape: [
      ...envShapes(shared.project, "project"),
      ...envShapes(shared.environment, "environment"),
      ...envShapes(service.env, "service"),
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

function serviceSecrets(service: ContextService): string[] {
  const d = service.detail;
  const settings = [service.env, d?.env, d?.buildArgs, d?.buildSecrets, d?.environment?.env, d?.environment?.project?.env];
  return [
    ...(service.secrets ?? []), d?.password, d?.databasePassword, d?.rootPassword, d?.databaseRootPassword, d?.refreshToken,
    ...[d?.customGitUrl, d?.registryUrl, d?.webhookUrl, service.dockerImage].flatMap(urlLogSecrets),
    ...settings.flatMap((text) => parseVariables(text ?? "").map((entry) => entry.value)),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
}

export async function projectContext(
  { projectId, environmentId, includeLogs }: ContextGraphOptions, input: ContextInput,
): Promise<UnifiedContextSnapshot> {
  const scope = { projectId, ...(environmentId === undefined ? {} : { environmentId }) };
  const selected = input.services.filter((s) => s.projectId === projectId
    && (environmentId === undefined || s.environmentId === environmentId))
    .sort((a, b) => compare(a.id, b.id));
  const ids = new Set<string>();
  for (const service of selected) {
    const type = service.kind === "database" ? service.engine : service.kind;
    const detailId = type && service.detail?.[`${type}Id`];
    if (!type || typeof service.id !== "string" || !CONTEXT_ID.test(service.id) || ids.has(service.id)
      || typeof service.environmentId !== "string" || !CONTEXT_ID.test(service.environmentId)
      || !input.shared.has(service.environmentId)
      || (detailId !== undefined && detailId !== service.id)
      || (service.detail?.projectId !== undefined && service.detail.projectId !== projectId)
      || (service.detail?.environmentId !== undefined && service.detail.environmentId !== service.environmentId)) {
      throw Object.assign(new Error("Cannot verify service scope."), { status: 403 });
    }
    ids.add(service.id);
  }

  const tails = includeLogs && input.readLogs
    ? await Promise.all(selected.filter((s) => !s.serverId && /^[\w.-]{1,128}$/.test(s.appName))
      .slice(0, MAX_LOG_SERVICES).map(async (s) => {
        try { return { id: s.id, tail: await input.readLogs!(s.appName) }; }
        catch { return null; } // Docker is optional. Never forward its exception.
      })) : [];

  const sources = selected.map((s) => ({ ...s, env: readReferenceEnvironment(s.env ?? "", "observe") }));
  const shared = [...input.shared.values()].flatMap((s) => [s.environment, s.project]);
  const secrets = new Set([
    ...sources.flatMap(serviceSecrets),
    ...shared.flatMap((text) => parseVariables(text).map((entry) => entry.value)),
  ]);
  const redact = contextRedactor([...secrets]);
  input.receiveRedactor?.(redact);
  const runtime = tails.flatMap((item) => item?.tail.secrets ?? []);
  const redactLog = runtime.length ? contextRedactor([...secrets, ...runtime]) : redact;
  const logs = tails.flatMap((item) => {
    if (!item?.tail.lines.length) return [];
    const excerpt = sanitizeLogExcerpt(item.id, item.tail.lines, redactLog);
    if (item.tail.truncated) excerpt.truncated = true;
    return [excerpt];
  });

  const services = sources.map((s) => projectService(s, input.shared.get(s.environmentId)!, redact));
  const edges = topology(sources);
  const pendingChanges = summarize(services);
  // Hash a fixed key order with canonical arrays. Volatile evidence and wall
  // clock time are part of the observation only, never the approval version.
  const graphRevision = hash({ scope, services, edges, pendingChanges, policyRevision: POLICY });
  const sequence = Date.now();
  const cursor = {
    graphRevision, policyRevision: POLICY, sequence, viewId: hash(scope),
    snapshotId: hash([graphRevision, sequence, logs]),
  };
  return { ...cursor, cursor, scope, asOf: new Date(sequence).toISOString(), services, edges, pendingChanges, logs };
}
