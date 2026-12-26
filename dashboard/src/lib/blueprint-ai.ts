import "server-only";
import type { AiNode } from "./ai-node";
import { AiNodeError, updateAiNodes } from "./ai-node-store";
import { aiVariables } from "./ai-wire";
import { invalid, isRecord } from "./blueprint/schema";
import type { ApplyResult, Blueprint } from "./blueprint/types";

/** Supply only public connection inputs. Never load a node's credential for a blueprint. */
export function bindBlueprintAi(blueprint: Blueprint, node: AiNode, supplied: unknown = {}, apply = false) {
  if (!isRecord(supplied)) invalid("inputs", "Expected an object of input values.");
  const vars = aiVariables(node);
  const endpoints = new Map([
    ["SWITCHYARD_AI_BASE_URL", vars.SWITCHYARD_AI_BASE_URL],
    ["AI_ENDPOINT", vars.SWITCHYARD_AI_BASE_URL],
  ]);
  if (node.providerType === "ollama") endpoints.set("OLLAMA_BASE_URL", vars.SWITCHYARD_AI_BASE_URL);
  if (vars.OPENAI_BASE_URL) {
    endpoints.set("OPENAI_API_BASE_URL", vars.OPENAI_BASE_URL);
    endpoints.set("OPENAI_BASE_URL", vars.OPENAI_BASE_URL);
  }
  if (vars.ANTHROPIC_BASE_URL) endpoints.set("ANTHROPIC_BASE_URL", vars.ANTHROPIC_BASE_URL);

  const aiInputs: Record<string, string> = {};
  const references = new Set<string>();
  for (const { key, type } of blueprint.inputs) {
    const url = endpoints.get(key);
    if (url && (type === "url" || type === "string")) {
      aiInputs[key] = url;
      references.add("${{input." + key + "}}");
    } else if (type === "string" && (key === "AI_MODEL" || key === "SWITCHYARD_AI_MODEL")) {
      aiInputs[key] = node.defaultModel;
    }
  }
  const consumers = blueprint.services.filter(({ env }) =>
    Object.values(env ?? {}).some((value) => references.has(value))
  ).map(({ id }) => id);
  if (!consumers.length) {
    invalid("aiNodeId", "No compatible AI endpoint input is wired to a service. Choose a matching node or use a SWITCHYARD_AI_BASE_URL input in the service environment.");
  }
  // Apply must match the values reviewed by the user, even if a node has
  // been edited since preview. A replan must not silently redirect credentials.
  for (const [key, value] of Object.entries(aiInputs)) {
    if ((apply || Object.hasOwn(supplied, key)) && supplied[key] !== value) {
      invalid("aiNodeId", "The AI node or its inputs changed. Go back and preview the blueprint again.");
    }
  }
  return { aiInputs, inputs: { ...supplied, ...aiInputs }, consumers };
}

/** Only successful creation results provide IDs. Never accept service IDs from the caller. */
export async function recordBlueprintAi(node: AiNode, consumers: string[], result: ApplyResult) {
  if (!result.ok) return;
  const ids = result.created.filter(({ kind, resourceId }) =>
    (kind === "application" || kind === "compose") && consumers.includes(resourceId)
  ).map(({ id }) => id);
  try {
    await updateAiNodes(node, (records) => {
      const saved = records.find((record) => record.node.id === node.id)?.node;
      if (!saved || saved.endpointUrl !== node.endpointUrl || saved.defaultModel !== node.defaultModel ||
          saved.providerType !== node.providerType) throw new AiNodeError("AI node changed.");
      saved.connectedServiceIds = [...new Set([...saved.connectedServiceIds, ...ids])];
    });
  } catch (error) {
    if (!(error instanceof AiNodeError)) throw error;
    // Provisioning has already completed. Retrying would duplicate resources.
    result.postDeployNotes.push("AI variables were set, but the canvas connection could not be saved. Check the AI node and rewire it from the canvas.");
  }
}
