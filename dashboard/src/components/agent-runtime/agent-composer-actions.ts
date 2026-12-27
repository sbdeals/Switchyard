import { legacyToolName, toolPermission, type AgentSettings } from "@/lib/agent-runtime/preferences-types";
import type { MutationKind, TurnRequest } from "@/lib/agent-runtime/types";
import type { ServiceContextNode, UnifiedContextSnapshot } from "@/lib/context-graph/types";

export const variableNamePattern = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const templateIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

export function canChange(settings: AgentSettings, action: MutationKind) {
  const permission = toolPermission(settings, legacyToolName(action));
  return permission === "ask" || (permission === "allow" && !!settings.revision);
}

export function targetService(graph: UnifiedContextSnapshot, id?: string) {
  if (!id) return;
  const matches = graph.services.filter(service => service.serviceId === id);
  if (matches.length === 1 && (!graph.scope.environmentId || graph.scope.environmentId === matches[0].environmentId)) {
    return matches[0];
  }
}

export function sharedVariables(service?: ServiceContextNode) {
  return service?.envShape.filter(item => item.isPresent && variableNamePattern.test(item.key)
    && (item.scope === "environment" || item.scope === "project")) ?? [];
}

// A plan comes only from the action controls. Never include an unsent chat draft.
export function actionRequest(graph: UnifiedContextSnapshot, settings: AgentSettings, selection: {
  action: MutationKind;
  serviceId?: string;
  envKey?: string;
  reference?: string;
  templateId?: string;
}): TurnRequest | undefined {
  const { action, serviceId, envKey, templateId } = selection;
  if (!canChange(settings, action)) return;
  const request: TurnRequest = { kind: "plan", action };
  if (toolPermission(settings, legacyToolName(action)) === "allow") {
    request.runNow = true;
    request.settingsRevision = settings.revision;
  }
  if (action === "blueprint.apply") {
    if (!graph.scope.environmentId || !templateId || !templateIdPattern.test(templateId)) return;
    return { ...request, templateId };
  }
  const service = targetService(graph, serviceId);
  if (!service) return;
  request.targetServiceId = service.serviceId;
  if (action === "service.deploy" || action === "service.restart") return request;
  if (action === "env.update" && envKey && variableNamePattern.test(envKey)) {
    const source = sharedVariables(service).find(item => `${item.scope}.${item.key}` === selection.reference);
    if (source && source.scope !== "service") {
      return { ...request, envKey, referenceScope: source.scope, referenceKey: source.key };
    }
  }
}
