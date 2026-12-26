import "server-only";
import { OTHER_PAGE_MESSAGE } from "../action-call";
import { authorizationFailure } from "../api-auth";
import { CONTEXT_ID } from "../context-graph/project";
import { request as dokploy, verifySessionForRequest } from "../dokploy";
import { isDashboardMutation } from "../request-origin";
import { AgentError, forbidden } from "./errors";
import { AgentSessionStore } from "./store";
import { AgentSupervisor, type DecisionRequest } from "./supervisor";
import { DRIVER_IDS, type AgentDriverId, type AgentScope, type AgentSession, type TurnRequest } from "./types";

type Principal = Awaited<ReturnType<typeof verifySessionForRequest>>;
type Body = Record<string, unknown>;
const headers = { "Cache-Control": "no-store" };
export const json = (data: unknown, status = 200) => Response.json(data, { status, headers });

export async function agentApi(request: Request, handler: (principal: Principal) => Promise<Response>) {
  if (request.method !== "GET" && request.method !== "HEAD" && !isDashboardMutation(request)) {
    return json({ error: OTHER_PAGE_MESSAGE, code: "forbidden" }, 403);
  }
  try {
    const principal = await verifySessionForRequest(request);
    return await handler(principal);
  } catch (error) {
    if (error instanceof AgentError) {
      return json({ error: error.message, code: error.status === 403 ? "forbidden" : undefined }, error.status);
    }
    return authorizationFailure(error);
  }
}

function hasAccess({ tree }: Principal, scope: AgentScope, resources: AgentSession["resources"] = []) {
  const project = tree.find((p) => p.projectId === scope.projectId);
  if (!project) return false;
  const envs = project.environments.filter((env) => !scope.environmentId || env.environmentId === scope.environmentId);
  if (scope.environmentId && !envs.length) return false;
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

/** No display email as authority. Older servers without an account ID get
 * session-local storage and no access to subscription launchers. */
export async function actorId() {
  const user = await dokploy<{ userId?: unknown; id?: unknown }>("user.get");
  const id = user.userId ?? user.id;
  return typeof id === "string" && CONTEXT_ID.test(id) ? id : undefined;
}

export async function supervisor(principal: Principal) {
  const actor = await actorId();
  const owner = actor ? `user:${actor}` : `session:${principal.session.dokployCookie}`;
  return new AgentSupervisor(new AgentSessionStore(owner),
    (scope, resources) => hasAccess(principal, scope, resources), actor);
}

function invalid(): never {
  throw new AgentError(400, "Invalid request.");
}

function only(value: Body, keys: string[]) {
  if (Object.keys(value).some((k) => !keys.includes(k))) invalid();
}

export async function body(request: Request, keys?: string[]): Promise<Body> {
  const reader = request.body?.getReader();
  if (!reader) invalid();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > 24 * 1024) {
      await reader.cancel();
      throw new AgentError(413, "Request too large.");
    }
    chunks.push(value);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { invalid(); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) invalid();
  const result = parsed as Body;
  if (keys) only(result, keys);
  return result;
}

export function query(request: Request, keys: string[]) {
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
  return DRIVER_IDS.find((id) => id === value) ?? invalid();
}

function key(value: unknown) {
  if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value)) invalid();
  return value;
}

export function turnInput(value: Body): TurnRequest {
  const { kind, prompt, action, expectedDriverId } = value;
  if (kind !== "ask" && kind !== "diagnose" && kind !== "plan") invalid();
  if (prompt !== undefined && (typeof prompt !== "string" || prompt.length > 4096)) invalid();
  if (kind === "ask" && !prompt?.trim()) invalid();
  const base = { kind, prompt, expectedDriverId: expectedDriverId === undefined ? undefined : driverId(expectedDriverId) } satisfies TurnRequest;
  const keys = Object.keys(base);
  if (kind !== "plan") {
    only(value, keys);
    return base;
  }
  keys.push("action");
  if (action === "blueprint.apply") {
    only(value, [...keys, "templateId"]);
    return { ...base, action, templateId: identifier(value.templateId) };
  }
  keys.push("targetServiceId");
  const targetServiceId = value.targetServiceId === undefined ? undefined : identifier(value.targetServiceId);
  if (action === "env.update") {
    only(value, [...keys, "envKey", "referenceKey", "referenceScope"]);
    const { referenceScope } = value;
    if (referenceScope !== "project" && referenceScope !== "environment") invalid();
    return { ...base, action, targetServiceId, referenceScope, envKey: key(value.envKey), referenceKey: key(value.referenceKey) };
  }
  if (action !== undefined && action !== "service.deploy" && action !== "service.restart") invalid();
  only(value, keys);
  return { ...base, action, targetServiceId };
}

export function decisionInput(value: Body): DecisionRequest {
  only(value, ["decision", "reason", "actionDigest"]);
  const { decision, reason, actionDigest } = value;
  if (decision !== "approve" && decision !== "reject") invalid();
  if (reason !== undefined && (decision !== "reject" || typeof reason !== "string" || reason.length > 500)) invalid();
  if (typeof actionDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(actionDigest)) {
    throw new AgentError(409, "Review the current action before deciding.");
  }
  return { decision, reason, actionDigest };
}
