import { ApiError } from "@/lib/api-client";
import {
  isAgentDriver, type AgentDriverId, type AgentScope, type AgentSession, type TurnRequest,
} from "@/lib/agent-runtime/types";
import type { UnifiedContextSnapshot } from "@/lib/context-graph/types";
import { hasMaskedVariables } from "./ContextGraphSummary";

// Record IDs from responses become URL path segments on the next POST.
export const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);

function sameScope(actual: AgentScope, scope: AgentScope) {
  return actual.projectId === scope.projectId && actual.environmentId === scope.environmentId;
}

export function checkSession(session: AgentSession, scope: AgentScope, expectedId?: string, expectedDriver?: AgentDriverId) {
  const inScope = (environmentId: string) => identifier(environmentId)
    && (!scope.environmentId || environmentId === scope.environmentId);
  if (!sameScope(session, scope) || !identifier(session.id) || (expectedId !== undefined && session.id !== expectedId)
    || (session.organizationId !== undefined && !identifier(session.organizationId))
    || !isAgentDriver(session.activeDriver) || (expectedDriver && session.activeDriver !== expectedDriver)
    || !session.resources.every((item) => identifier(item.serviceId) && inScope(item.environmentId))
    || !session.handoffs.every((item) => isAgentDriver(item.fromDriver) && isAgentDriver(item.toDriver)
      && (!item.scope || sameScope(item.scope, scope)) && (!item.sessionId || item.sessionId === session.id))
    || new Set(session.turns.map((item) => item.id)).size !== session.turns.length
    || !session.turns.every((item) => identifier(item.id) && isAgentDriver(item.driverId)
      && ["ask", "diagnose", "plan"].includes(item.kind) && ["builtin", "external"].includes(item.source)
      && (item.driverId !== "builtin" || item.source === "builtin")
      && (!item.artifact || item.artifact.serviceIds.every(identifier))
      && typeof item.prompt === "string" && typeof item.response === "string" && item.approvalIds.every(identifier))
    || new Set(session.approvals.map((item) => item.id)).size !== session.approvals.length
    || !session.approvals.every(({ id, status, action, actionDigest, runNow }) => identifier(id)
      && ["pending_approval", "approved", "executed", "failed", "rejected"].includes(status)
      && (runNow === undefined || (runNow === true && ["approved", "executed", "failed"].includes(status)))
      && ["medium", "high"].includes(action.risk) && typeof action.graphRevision === "string"
      && typeof actionDigest === "string" && actionDigest && inScope(action.environmentId)
      && ["service.deploy", "service.restart", "env.update", "blueprint.apply"].includes(action.kind)
      && identifier(action.targetId) && typeof action.targetName === "string" && typeof action.diff === "string")) {
    throw new Error("Unexpected session.");
  }
}

export function checked(graph: UnifiedContextSnapshot, scope: AgentScope) {
  const statuses = ["idle", "running", "done", "error", "cancelled", "unknown"];
  if (!sameScope(graph.scope, scope) || !hasMaskedVariables(graph)
    || typeof graph.graphRevision !== "string" || !graph.graphRevision || !Array.isArray(graph.edges)
    || typeof graph.asOf !== "string" || !Number.isFinite(Date.parse(graph.asOf))
    || new Set(graph.services.map((item) => item.serviceId)).size !== graph.services.length
    || !(graph.pendingChanges.count === null || Number.isSafeInteger(graph.pendingChanges.count))
    || graph.services.some((service) => !identifier(service.serviceId) || !identifier(service.environmentId)
      || typeof service.name !== "string" || !["application", "database", "compose"].includes(service.kind)
      || !["running", "degraded", "checking", "not-running", "unavailable"].includes(service.health)
      || !statuses.includes(service.status) || !service.deployments.every((item) => statuses.includes(item.status))
      || (scope.environmentId && service.environmentId !== scope.environmentId))) throw new Error("Unexpected graph.");
  return graph;
}

const validKey = (key?: string) => typeof key === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key);

/** Copy only the fields tied to the user's explicit choice. Reads cannot carry a mutation. */
export function turnBody(input: TurnRequest, expectedDriverId: AgentDriverId, graph: UnifiedContextSnapshot, live: boolean) {
  const { kind, prompt, action, targetServiceId, templateId, envKey, referenceScope, referenceKey } = input;
  if ((prompt !== undefined && (typeof prompt !== "string" || prompt.length > 4096))
    || (kind === "ask" && !prompt?.trim())) throw new ApiError("Check the question and try again.", 400);
  const body: TurnRequest = { kind, prompt, expectedDriverId };
  if (kind === "ask" || kind === "diagnose") return body;
  if (kind !== "plan" || !action) throw new ApiError("Choose a change to review.", 400);
  body.action = action;
  if (action === "blueprint.apply") {
    if (!graph.scope.environmentId || !identifier(templateId)) throw new ApiError("Choose an environment and template.", 400);
    body.templateId = templateId;
  } else {
    const service = graph.services.find((item) => item.serviceId === targetServiceId);
    if (!service || !["service.deploy", "service.restart", "env.update"].includes(action)) {
      throw new ApiError("Choose a change and a target service.", 400);
    }
    body.targetServiceId = service.serviceId;
    if (action === "env.update") {
      if (!validKey(envKey) || !validKey(referenceKey) || !["project", "environment"].includes(referenceScope ?? "")
        || !service.envShape.some((item) => item.scope === referenceScope && item.isPresent && item.key === referenceKey)) {
        throw new ApiError("Choose an existing shared variable.", 400);
      }
      Object.assign(body, { envKey, referenceScope, referenceKey });
    }
  }
  if (input.runNow || input.settingsRevision !== undefined) {
    if (!live || typeof input.settingsRevision !== "string" || !/^[a-f0-9]{64}$/.test(input.settingsRevision)) {
      throw new ApiError("Reload agent settings before continuing.", 400);
    }
    body.settingsRevision = input.settingsRevision;
    if (input.runNow === true) body.runNow = true;
  }
  return body;
}

/** A replay may not be the latest turn. Bind the answer and any effect to this exact request. */
export function confirmedTurn(session: AgentSession, input: TurnRequest, graph: UnifiedContextSnapshot, replayed?: true) {
  const matches = session.turns.filter((item) => item.requestId === input.requestId);
  const [turn] = matches;
  if (matches.length !== 1 || turn.kind !== input.kind || turn.driverId !== input.expectedDriverId
    || turn.approvalIds.length !== (input.kind === "plan" ? 1 : 0)) throw new Error("Unconfirmed turn.");
  if (input.kind !== "plan") return;
  const record = session.approvals.find((item) => item.id === turn.approvalIds[0]);
  const action = record?.action;
  const targetEnvironment = input.action === "blueprint.apply" ? graph.scope.environmentId
    : graph.services.find((service) => service.serviceId === input.targetServiceId)?.environmentId;
  if (!record || !action || action.kind !== input.action || action.targetId !== (input.templateId ?? input.targetServiceId)
    || action.environmentId !== targetEnvironment || (!input.runNow && !replayed && record.status !== "pending_approval")
    || (action.kind === "env.update" && (action.envKey !== input.envKey || action.referenceKey !== input.referenceKey
      || action.referenceScope !== input.referenceScope)) || input.runNow !== record.runNow
    || (input.runNow && !["approved", "executed", "failed"].includes(record.status))) {
    throw new Error("Unconfirmed change.");
  }
  return record;
}
