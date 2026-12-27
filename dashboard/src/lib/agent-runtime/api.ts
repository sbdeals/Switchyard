import "server-only";
import { OTHER_PAGE_MESSAGE } from "../action-call";
import { apiSessionFailure, unauthorized } from "../api-auth";
import { CONTEXT_ID } from "../context-graph/project";
import type { UnifiedContextSnapshot } from "../context-graph/types";
import { matchesActiveOrganization, request as dokploy, verifySessionForRequest, withVerifiedSession } from "../dokploy";
import { SESSION_COOKIE } from "../session";
import { isDashboardMutation } from "../request-origin";
import { canAdministerWorkspace, canEditWorkspace } from "../workspace-access";
import { AgentError, forbidden } from "./errors";
import { AgentSessionStore, checkRecordId } from "./store";
import { AgentSupervisor, type DecisionRequest } from "./supervisor";
import { serviceType } from "./actions";
import { receiptRole } from "./receipts";
import { isToolName, validateToolInput } from "./tools/catalog";
import { isAgentDriver, type AgentDriverId, type AgentScope, type AgentSession, type TurnRequest } from "./types";

type Principal = Awaited<ReturnType<typeof verifySessionForRequest>> & { secrets: string[]; request: Request };
type Body = Record<string, unknown>;
const headers = { "Cache-Control": "no-store" };
export const json = (data: unknown, status = 200) => Response.json(data, { status, headers });

/** One allowlist for regular JSON and errors after streaming headers have been sent. */
export function agentFailure(error: unknown) {
  if (error instanceof AgentError) {
    return json({ error: error.message, code: error.status === 403 ? "forbidden" : undefined }, error.status);
  }
  if (error instanceof DOMException && error.name === "AbortError") {
    return json({ error: "Turn stopped.", code: "cancelled" }, 409);
  }
  return apiSessionFailure(error) ?? json({ error: "Workspace unavailable.", code: "unavailable" }, 503);
}

function requestSecrets({ headers }: Request, dokployCookie: string): string[] {
  const values = new Set<string>();
  for (const cookie of [dokployCookie, headers.get("cookie") ?? ""]) {
    values.add(cookie);
    for (const part of cookie.split(";")) {
      const value = part.slice(part.indexOf("=") + 1).trim();
      values.add(value);
      try { values.add(decodeURIComponent(value)); } catch { /* Keep the literal. */ }
    }
  }
  for (const name of ["authorization", "proxy-authorization", "x-api-key", "x-dokploy-api-key"]) {
    const header = headers.get(name);
    if (header) {
      values.add(header);
      values.add(header.replace(/^\S+\s+/, ""));
    }
  }
  return [...values].filter(Boolean);
}

export async function agentApi(
  request: Request,
  handler: (principal: Principal, params: Record<string, string>) => Promise<Response>,
  allowedQuery: string[] = [],
) {
  if (request.method !== "GET" && request.method !== "HEAD" && !isDashboardMutation(request, { requireMatchingOrigin: true })) {
    return json({ error: OTHER_PAGE_MESSAGE, code: "forbidden" }, 403);
  }
  try {
    const tokens = request.headers.get("cookie")?.split(";").filter((p) => p.trim().startsWith(SESSION_COOKIE + "="));
    if (tokens && tokens.length > 1) return unauthorized();
    const verified = await verifySessionForRequest(request);
    if (request.method === "DELETE" && request.body) {
      // Next can provide an empty request stream even without a payload.
      const reader = request.body.getReader();
      if (!(await reader.read().catch(invalid)).done) {
        void reader.cancel().catch(() => undefined);
        invalid();
      }
    }
    const params = query(request, allowedQuery);
    const secrets = requestSecrets(request, verified.session.dokployCookie);
    return await withVerifiedSession(verified, () => handler({ ...verified, secrets, request }, params));
  } catch (error) {
    return agentFailure(error);
  }
}

function hasAccess({ tree }: Principal, scope: AgentScope | AgentSession, resources: AgentSession["resources"] = []) {
  const projects = tree.filter((p) => p.projectId === scope.projectId);
  if (projects.length !== 1) return false;
  const [project] = projects;
  if (project.organizationId != null && (typeof project.organizationId !== "string" || !CONTEXT_ID.test(project.organizationId))) return false;
  if ("resources" in scope && scope.organizationId !== project.organizationId) return false;
  const envs = project.environments.filter((env) => !scope.environmentId || env.environmentId === scope.environmentId);
  if (scope.environmentId && envs.length !== 1) return false;
  if (envs.some((env) => env.projectId !== undefined && env.projectId !== project.projectId)) return false;
  if (new Set(envs.map((env) => env.environmentId)).size !== envs.length) return false;
  return resources.every(({ serviceId, environmentId, type }) => {
    const env = envs.find((e) => e.environmentId === environmentId);
    if (!env) return false;
    switch (type) {
      case "application": return env.applications?.some((s) => s.applicationId === serviceId);
      case "compose": return env.compose?.some((s) => s.composeId === serviceId);
      case "postgres": return env.postgres?.some((s) => s.postgresId === serviceId);
      case "mysql": return env.mysql?.some((s) => s.mysqlId === serviceId);
      case "mariadb": return env.mariadb?.some((s) => s.mariadbId === serviceId);
      case "mongo": return env.mongo?.some((s) => s.mongoId === serviceId);
      case "redis": return env.redis?.some((s) => s.redisId === serviceId);
      default: return false;
    }
  });
}

export function checkSnapshot(principal: Principal, scope: AgentScope, graph: UnifiedContextSnapshot) {
  if (graph.scope.projectId !== scope.projectId || graph.scope.environmentId !== scope.environmentId
    || !hasAccess(principal, scope, graph.services.map((s) => ({
      serviceId: s.serviceId, environmentId: s.environmentId, type: serviceType(s),
    })))) forbidden();
}

/** No display email as authority. Older servers without an account ID get
 * session-local storage and no access to subscription launchers. */
export async function identity(principal: Principal) {
  const user = await dokploy<{ userId?: unknown; id?: unknown; activeOrganizationId?: unknown; organizationId?: unknown; role?: unknown }>("user.get");
  const id = user.userId ?? user.id;
  const org = user.activeOrganizationId ?? user.organizationId ?? undefined;
  if (org != null && (typeof org !== "string" || !CONTEXT_ID.test(org))) forbidden();
  const active = matchesActiveOrganization(user, principal.tree);
  const actor = typeof id === "string" && CONTEXT_ID.test(id) ? id : undefined;
  // Match the workflow API's explicit user and organization requirements.
  const canManage = active && !!actor && actor === user.userId && !!org && org === user.organizationId
    && canAdministerWorkspace(user.role);
  const connectionOrg = active && actor && actor === user.userId && org && org === user.organizationId
    && canEditWorkspace(user.role) ? org : undefined;
  return { actor, org, active, canEdit: active && canEditWorkspace(user.role), canManage, connectionOrg, role: receiptRole(user.role) };
}

export async function checkGraphOrganization(principal: Principal, projectId: string) {
  if (principal.tree.some((p) => p.projectId === projectId && p.organizationId !== undefined)
      && !(await identity(principal)).active) forbidden();
}

export function agentStore(principal: Principal, { actor, org }: Awaited<ReturnType<typeof identity>>) {
  const owner = actor ? `user:${actor}` : `session:${principal.session.dokployCookie}`;
  const namespace = org ? JSON.stringify([org, owner]) : owner;
  return new AgentSessionStore(namespace);
}

export async function supervisor(principal: Principal, account?: Awaited<ReturnType<typeof identity>>, source: "interactive" | "scheduled" = "interactive") {
  account ??= await identity(principal);
  const { actor, org, active, canEdit, connectionOrg } = account;
  if (source === "interactive" && actor && active && canEdit) {
    const { rememberTaskSession } = await import("./tools/tasks");
    rememberTaskSession(actor, org, principal.request);
  }
  let projects = principal.tree;
  // A long-running model call or lock wait can outlive a role or project
  // membership. Recheck the original request's credential, never ambient cookies.
  const revalidate = async (session: AgentSession, requireEdit: boolean, removedProject = false) => {
    const verified = await verifySessionForRequest(principal.request);
    if (verified.session.dokployCookie !== principal.session.dokployCookie) forbidden();
    const fresh = { ...principal, ...verified };
    const current = await identity(fresh);
    const justRemoved = removedProject && !session.resources.length && canAdministerWorkspace(current.role)
      && !fresh.tree.some(p => p.projectId === session.projectId);
    if (!current.active || current.actor !== actor || current.org !== org
      || (requireEdit && (!canEdit || !current.canEdit))
      || (!justRemoved && !hasAccess(fresh, session, session.resources))) forbidden();
    if (source === "scheduled" && (!actor || !(await import("./tools/tasks")).taskSessionCurrent(actor, org, principal.request))) forbidden();
    projects = fresh.tree;
    return current.role;
  };
  return new AgentSupervisor(agentStore(principal, account),
    (scope, resources) => active && hasAccess(principal, scope, resources),
    canEdit, revalidate, actor, principal.secrets,
    (projectId) => principal.tree.find((p) => p.projectId === projectId)?.organizationId, connectionOrg, account.role,
    (projectId) => projects.find(p => p.projectId === projectId), org);
}

function invalid(): never {
  throw new AgentError(400, "Invalid request.");
}

function only(value: Body, keys: string[]) {
  if (Object.keys(value).some((k) => !keys.includes(k))) invalid();
}

export async function body(request: Request, keys?: string[], limit = 24 * 1024): Promise<Body> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") invalid();
  const size = request.headers.get("content-length");
  if (size !== null && (!/^\d+$/.test(size) || Number(size) > limit)) invalid();
  const reader = request.body?.getReader();
  if (!reader) invalid();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read().catch(invalid);
    if (done) break;
    length += value.length;
    if (length > limit) {
      void reader.cancel().catch(() => undefined);
      invalid();
    }
    if (value.length) chunks.push(value);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { invalid(); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) invalid();
  const result = parsed as Body;
  if (keys) only(result, keys);
  return result;
}

function query(request: Request, keys: string[]) {
  const params = new URL(request.url).searchParams;
  for (const key of params.keys()) {
    if (!keys.includes(key) || params.getAll(key).length !== 1) invalid();
  }
  return Object.fromEntries(params);
}

function identifier(value: unknown) {
  if (typeof value !== "string" || !CONTEXT_ID.test(value)) invalid();
  return value;
}

export function checkedScope(principal: Principal, input: Body): AgentScope {
  const scope = {
    projectId: identifier(input.projectId),
    environmentId: input.environmentId === undefined ? undefined : identifier(input.environmentId),
  };
  if (!hasAccess(principal, scope)) forbidden();
  return scope;
}

export function driverId(value: unknown): AgentDriverId {
  return isAgentDriver(value) ? value : invalid();
}

export function expectedDriver(value: unknown): AgentDriverId | undefined {
  if (value === undefined) return undefined;
  if (!isAgentDriver(value)) throw new AgentError(409, "Driver changed. Refresh the session.");
  return value;
}

function key(value: unknown) {
  if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value)) invalid();
  return value;
}

export function turnInput(value: Body): TurnRequest {
  const { kind, prompt, action, expectedDriverId, requestId, runNow, settingsRevision } = value;
  if (kind !== "ask" && kind !== "diagnose" && kind !== "plan") invalid();
  if (prompt !== undefined && (typeof prompt !== "string" || prompt.length > 4096)) invalid();
  if (kind === "ask" && !prompt?.trim() && value.tool === undefined) invalid();
  if (requestId !== undefined) {
    if (typeof requestId !== "string") invalid();
    checkRecordId(requestId);
  }
  const base = { kind, prompt, requestId, expectedDriverId: expectedDriver(expectedDriverId) } satisfies TurnRequest;
  const keys = Object.keys(base);
  if (kind === "ask" && value.tools === true) {
    only(value, [...keys, "tools", "tool", "settingsRevision"]);
    if (!requestId || !base.expectedDriverId || typeof settingsRevision !== "string" || !/^[a-f0-9]{64}$/.test(settingsRevision)) invalid();
    const request: TurnRequest = { ...base, tools: true, settingsRevision };
    if (value.tool !== undefined) {
      if (!value.tool || typeof value.tool !== "object" || Array.isArray(value.tool)) invalid();
      const tool = value.tool as Body;
      only(tool, ["name", "input"]);
      if (!isToolName(tool.name)) invalid();
      try {
        request.tool = { name: tool.name, input: validateToolInput(tool.name, tool.input) };
      } catch { invalid(); }
    }
    return request;
  }
  if (kind !== "plan") {
    only(value, keys);
    return base;
  }
  keys.push("action", "runNow", "settingsRevision");
  if (settingsRevision !== undefined && (typeof settingsRevision !== "string" || !/^[a-f0-9]{64}$/.test(settingsRevision))) invalid();
  if (runNow !== undefined && (runNow !== true || !requestId || !settingsRevision || !action)) invalid();
  const plan = { ...base, runNow, settingsRevision } satisfies TurnRequest;
  if (action === "blueprint.apply") {
    only(value, [...keys, "templateId"]);
    return { ...plan, action, templateId: identifier(value.templateId) };
  }
  keys.push("targetServiceId");
  const targetServiceId = value.targetServiceId === undefined ? undefined : identifier(value.targetServiceId);
  if (runNow && !targetServiceId) invalid();
  if (action === "env.update") {
    only(value, [...keys, "envKey", "referenceKey", "referenceScope"]);
    const { referenceScope } = value;
    if (referenceScope !== "project" && referenceScope !== "environment") invalid();
    return { ...plan, action, targetServiceId, referenceScope, envKey: key(value.envKey), referenceKey: key(value.referenceKey) };
  }
  if (action !== undefined && action !== "service.deploy" && action !== "service.restart") invalid();
  only(value, keys);
  return { ...plan, action, targetServiceId };
}

export function decisionInput(value: Body): DecisionRequest {
  only(value, ["decision", "reason", "actionDigest", "fields"]);
  const { decision, reason, actionDigest, fields } = value;
  if (decision !== "approve" && decision !== "reject") invalid();
  if (reason !== undefined && (decision !== "reject" || typeof reason !== "string" || reason.length > 500)) invalid();
  if (typeof actionDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(actionDigest)) {
    throw new AgentError(409, "Review the current action before deciding.");
  }
  if (fields !== undefined) {
    if (decision !== "approve" || !fields || typeof fields !== "object" || Array.isArray(fields)
      || Object.keys(fields).length !== 1 || Object.values(fields).some(v => typeof v !== "string" || !v.length || v.length > 16384)) invalid();
    return { decision, reason, actionDigest, fields: fields as Record<string, string> };
  }
  return { decision, reason, actionDigest };
}
