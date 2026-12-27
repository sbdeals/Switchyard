import { ApiError } from "@/lib/api-client";
import { getTool, isToolName, validateToolInput } from "@/lib/agent-runtime/tools/catalog";
import {
  isAgentDriver, type AgentDriverId, type AgentScope, type AgentSession, type ToolCallRecord, type TurnRequest,
} from "@/lib/agent-runtime/types";
import type { UnifiedContextSnapshot } from "@/lib/context-graph/types";
import { hasMaskedVariables } from "./ContextGraphSummary";

// Record IDs from responses become URL path segments on the next POST.
export const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);

const validKey = (key?: string) => typeof key === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key);
const validRevision = (value?: string) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const validDate = (value: string) => typeof value === "string" && Number.isFinite(Date.parse(value));

function validTool(tool: ToolCallRecord) {
  return identifier(tool.id) && isToolName(tool.name)
    && ["pending_approval", "approved", "executed", "failed", "rejected", "denied"].includes(tool.status)
    && ["ask", "allow", "deny"].includes(tool.mode)
    && (tool.status !== "pending_approval" || tool.mode === "ask" || (tool.mode === "allow" && !!tool.secretField))
    && typeof tool.actionDigest === "string" && /^sha256:[a-f0-9]{64}$/.test(tool.actionDigest)
    && typeof tool.graphRevision === "string" && !!tool.graphRevision && validRevision(tool.settingsRevision)
    && typeof tool.preview === "string" && (tool.output === undefined || typeof tool.output === "string")
    && validDate(tool.createdAt) && validDate(tool.expiresAt)
    && (tool.decidedAt === undefined || validDate(tool.decidedAt))
    && (tool.completedAt === undefined || validDate(tool.completedAt))
    && (tool.secretField === undefined || (tool.name === "ask_for_secret" && validKey(tool.secretField)))
    && (tool.name !== "ask_for_secret" || tool.status !== "pending_approval" || !!tool.secretField)
    && !("input" in tool) && !("fields" in tool);
}

function sameScope(actual: AgentScope, scope: AgentScope) {
  return actual.projectId === scope.projectId && actual.environmentId === scope.environmentId;
}

export function checkSession(session: AgentSession, scope: AgentScope, expectedId?: string, expectedDriver?: AgentDriverId) {
  const inScope = (environmentId: string) => identifier(environmentId)
    && (!scope.environmentId || environmentId === scope.environmentId);
  // Both review types share one URL namespace. Never accept an ambiguous ID.
  const reviewIds = [...session.approvals.map(item => item.id), ...session.turns.flatMap(turn => turn.tools?.map(tool => tool.id) ?? [])];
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
      && (item.tools === undefined || (item.kind === "ask" && Array.isArray(item.tools) && item.tools.every(validTool)))
      && typeof item.prompt === "string" && typeof item.response === "string" && item.approvalIds.every(identifier))
    || new Set(reviewIds).size !== reviewIds.length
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

/** Tool access comes from the displayed settings, never from a draft or an old action. */
export function turnBody(
  input: TurnRequest, expectedDriverId: AgentDriverId, graph: UnifiedContextSnapshot, live: boolean, settingsRevision?: string,
) {
  const { kind, prompt, action, targetServiceId, templateId, envKey, referenceScope, referenceKey } = input;
  if ((prompt !== undefined && (typeof prompt !== "string" || prompt.length > 4096))
    || (kind === "ask" && !input.tool && !prompt?.trim())) throw new ApiError("Check the question and try again.", 400);
  if (input.tool !== undefined && (!live || kind !== "ask")) throw new ApiError("Choose a tool in Agent.", 400);
  const body: TurnRequest = { kind, prompt, expectedDriverId };
  if (live && kind === "ask") {
    if (!validRevision(settingsRevision)) throw new ApiError("Reload agent settings before continuing.", 400);
    body.tools = true;
    body.settingsRevision = settingsRevision;
    if (input.tool !== undefined) {
      try {
        const { name, input: args } = input.tool;
        if (!isToolName(name)) throw new Error("Unknown tool.");
        body.tool = { name, input: validateToolInput(name, args) };
        // A direct request has its own server-generated title. Never include a draft.
        delete body.prompt;
      } catch {
        throw new ApiError("Check the tool and its fields.", 400);
      }
    }
  }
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
    if (!live || !validRevision(input.settingsRevision)) {
      throw new ApiError("Reload agent settings before continuing.", 400);
    }
    body.settingsRevision = input.settingsRevision;
    if (input.runNow === true) body.runNow = true;
  }
  return body;
}

/** A replay may not be the latest turn. Return whether this request warrants a fresh workspace read. */
export function confirmedTurn(session: AgentSession, input: TurnRequest, graph: UnifiedContextSnapshot, replayed?: true) {
  const matches = session.turns.filter((item) => item.requestId === input.requestId);
  const [turn] = matches;
  if (matches.length !== 1 || turn.kind !== input.kind || turn.driverId !== input.expectedDriverId
    || turn.approvalIds.length !== (input.kind === "plan" ? 1 : 0)) throw new Error("Unconfirmed turn.");
  const tools = turn.tools ?? [];
  if ((input.tool && (tools.length !== 1 || tools[0].name !== input.tool.name))
    || tools.some(tool => !input.tools || tool.settingsRevision !== input.settingsRevision)) {
    throw new Error("Unconfirmed tool request.");
  }
  if (input.kind !== "plan") {
    return tools.some(tool => ["approved", "executed", "failed"].includes(tool.status) && getTool(tool.name).risk !== "look");
  }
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
  return !!record.runNow;
}
