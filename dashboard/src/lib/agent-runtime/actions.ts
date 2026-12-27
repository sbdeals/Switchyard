import "server-only";
import { createHmac } from "node:crypto";
import { aiEditorSource } from "../ai-service-key";
import type { ServiceContextNode, UnifiedContextSnapshot } from "../context-graph/types";
import {
  applicationAction, composeAction, databaseAction, deployTemplate, getSharedVariables,
  listTemplates, patchServiceEnvironment, request, saveEnvironment,
  type MountServiceType,
} from "../dokploy";
import { configurationHashes } from "../pending-changes";
import { readReferenceEnvironment } from "../reference-environment";
import { prepareReferenceEnvironment } from "../reference-variables-server";
import { setVariable, sharedReference, variableValues } from "../shared-variables";
import { AgentError, conflict, forbidden } from "./errors";
import type { ProposedAction, TurnRequest } from "./types";

interface PreparedAction {
  action: ProposedAction;
  execute: () => Promise<void>;
}

export function serviceType(node: ServiceContextNode): MountServiceType {
  if (node.kind !== "database") return node.kind;
  if (!node.engine) forbidden();
  return node.engine;
}

async function lifecycle(type: MountServiceType, id: string, operation: "deploy" | "stop" | "start") {
  if (type === "application") return applicationAction(id, operation);
  if (type === "compose") return composeAction(id, operation);
  return databaseAction(type, id, operation);
}

// Opaque even for a low-entropy secret. Never return configurationHashes or a
// plain digest of shared values to an API caller or an agent.
function versionOf(value: unknown) {
  const secret = process.env.SWITCHYARD_SESSION_SECRET;
  if (!secret) throw new Error("Cannot version this action.");
  return createHmac("sha256", secret).update("agent-runtime:state:v1\0").update(JSON.stringify(value)).digest("hex");
}

/** All callers bind the same raw settings and resolved references to review.
 * These values stay on the server. Only the opaque version may be stored. */
export async function reviewServiceState(projectId: string, node: ServiceContextNode) {
  const type = serviceType(node);
  const { serviceId: targetId, environmentId } = node;
  // Recheck the target's location, settings and shared variables even for
  // databases, where workspace pending-change tracking can be unavailable.
  const [detail, shared] = await Promise.all([
    request<Record<string, unknown>>(`${type}.one?${type}Id=${encodeURIComponent(targetId)}`),
    getSharedVariables(projectId, environmentId),
  ]);
  if (detail.environmentId !== environmentId || detail[`${type}Id`] !== targetId
    || (detail.projectId !== undefined && detail.projectId !== projectId)) forbidden();
  // Pending-change tracking normalizes dotenv, skips hidden credentials and
  // doesn't cover moving a workload to another server. Bind those inputs too.
  const version = async (env?: string) => {
    // Resolution reads the caller's authorized siblings without saving anything.
    // Rotating a referenced database password need not change the public graph.
    const resolved = env && env.includes("${{") ? await prepareReferenceEnvironment(request, type, targetId, env) : env;
    return versionOf([type, targetId, environmentId, detail.serverId, detail.appName,
      configurationHashes(detail), detail.env, detail.buildArgs, detail.buildSecrets, detail.password, detail.rootPassword,
      detail.domains, detail.isolatedDeployment, detail.buildServerId, detail.composePath, detail.gitlabBuildPath,
      detail.bitbucketBuildPath, detail.giteaBuildPath, detail.azureDevopsBuildPath, detail.dropBuildPath,
      detail.updateConfigSwarm, detail.rollbackConfigSwarm, shared, resolved]);
  };
  return { detail, shared, version };
}

/** Only structured user choices reach this allowlist. Model output has no effect authority. */
export async function prepareAction(
  graph: UnifiedContextSnapshot, input: TurnRequest, idempotencyKey: string, redact: (text: string) => string,
): Promise<PreparedAction> {
  if (input.kind !== "plan") throw new AgentError(400, "Choose an action.");
  const { graphRevision, scope } = graph;
  const common = { idempotencyKey, graphRevision };
  if (input.action === "blueprint.apply") {
    const { environmentId } = scope;
    const targetId = input.templateId;
    if (!environmentId || !targetId || redact(targetId) !== targetId) {
      throw new AgentError(400, "Choose an environment and a template.");
    }
    const template = (await listTemplates()).find((item) => item.id === targetId);
    if (!template || typeof template.version !== "string" || !/^[\w.+-]{1,80}$/.test(template.version)
      || redact(template.version) !== template.version) conflict();
    const templateVersion = template.version;
    return {
      action: {
        ...common, kind: input.action, environmentId, targetId, targetName: targetId,
        stateVersion: versionOf([targetId, templateVersion]), templateVersion, risk: "high",
        diff: [
          `+ Provision Compose template ${targetId} @ ${templateVersion} in ${environmentId}`,
          "+ Use template defaults, generated variables, mounts and domains.",
          "+ Join dokploy-network and convert supported data mounts to named volumes. Leave stopped.",
        ].join("\n"),
      },
      execute: async () => { await deployTemplate(targetId, environmentId, scope.projectId); },
    };
  }

  // Older review-only clients could omit a lone target. Never select an
  // operation implicitly or infer a target for immediate execution.
  const node = input.targetServiceId
    ? graph.services.find((item) => item.serviceId === input.targetServiceId)
    : !input.runNow && graph.services.length === 1 ? graph.services[0] : undefined;
  if (!node && input.targetServiceId) forbidden();
  if (!input.action) throw new AgentError(400, "Choose an action.");
  if (!node) throw new AgentError(400, "Choose a target service.");
  const kind = input.action;
  const type = serviceType(node);
  const { serviceId: targetId, name: targetName, environmentId } = node;
  const { detail, shared, version } = await reviewServiceState(scope.projectId, node);
  const target = { ...common, targetId, targetName, environmentId };
  if (kind === "env.update") {
    const { envKey, referenceScope, referenceKey } = input;
    if (!envKey || !referenceScope || !referenceKey || redact(envKey) !== envKey || redact(referenceKey) !== referenceKey
      || !Object.hasOwn(variableValues(shared[referenceScope]), referenceKey)) {
      throw new AgentError(400, "Choose a variable and an existing shared reference.");
    }
    if (detail.env !== null && typeof detail.env !== "string") conflict();
    const before = readReferenceEnvironment(detail.env ?? "");
    const reference = sharedReference(referenceScope, referenceKey);
    const after = setVariable(before, envKey, reference);
    if (before === after) throw new AgentError(409, "This reference is already set.");
    const previous = node.envShape.find((item) => item.scope === "service" && item.key === envKey);
    return {
      action: {
        ...target, stateVersion: await version(after), kind, risk: "high", envKey, referenceScope, referenceKey,
        diff: `- ${envKey}=${previous?.maskedPreview ?? "[UNSET]"}\n+ ${envKey}=${reference}\nSave variables only. Deploy separately.`,
      },
      execute: async () => {
        if (type === "application" || type === "compose") {
          // Compare under the same locks used by AI wiring. A competing save
          // after the approval checkpoint must invalidate this edit.
          await patchServiceEnvironment(type, targetId, { projectId: scope.projectId, environmentId }, true, (current) => {
            if (aiEditorSource(current) !== aiEditorSource(before)) conflict();
            return { env: setVariable(current, envKey, reference), result: undefined };
          });
        } else await saveEnvironment(type, targetId, after);
      },
    };
  }
  if (kind !== "service.restart" && kind !== "service.deploy") conflict();
  const deploy = kind === "service.deploy";
  return {
    action: {
      ...target, stateVersion: await version(deploy && typeof detail.env === "string" ? readReferenceEnvironment(detail.env) : undefined),
      kind, risk: deploy ? "high" : "medium",
      diff: `- ${targetId} · ${node.status} / ${node.health}\n+ ` + (deploy
        ? `Deploy ${node.dockerImage ?? node.sourceType ?? type} with current settings and resolved references (${node.pending.count ?? "unknown"} pending changes). Replace running workload.`
        : `Stop then start ${type} ${targetId}. Expect a service interruption.`),
    },
    execute: async () => {
      if (deploy) await lifecycle(type, targetId, "deploy");
      else {
        await lifecycle(type, targetId, "stop");
        await lifecycle(type, targetId, "start");
      }
    },
  };
}
