import "server-only";
import { createHmac } from "node:crypto";
import { unstable_rethrow } from "next/navigation";
import { openAiBaseUrl } from "./ai-endpoint";
import { isAiModel, type AiNode, type AiWirePreview } from "./ai-node";
import { aiKeyBases, aiKeyReference, hasDuplicateAiBinding } from "./ai-service-key";
import { patchServiceEnvironment } from "./dokploy";
import { appendDotenvKey, parseDotenvRaw, setDotenvValue } from "./dotenv-raw";
import { PendingChangesError } from "./pending-changes";
import { ReferenceVariableError } from "./reference-environment";

interface Target {
  serviceId: string;
  serviceType: "application" | "compose";
}

export class AiWireError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export function aiVariables(node: AiNode): Record<string, string> {
  if (!isAiModel(node.defaultModel) || (node.fallbackModel !== undefined && !isAiModel(node.fallbackModel))) {
    throw new AiWireError("Choose a valid model name before wiring this node.", 400);
  }
  // Ollama's native API and the Anthropic SDK use a root, OpenAI clients
  // expect /v1. Don't send an OpenAI client's credentials to Anthropic.
  const v1 = openAiBaseUrl(node.endpointUrl);
  const root = v1.replace(/\/v1$/, "");
  const anthropic = node.providerType === "anthropic-compatible";
  return {
    SWITCHYARD_AI_BASE_URL: node.providerType === "ollama" || anthropic ? root : v1,
    SWITCHYARD_AI_MODEL: node.defaultModel,
    SWITCHYARD_AI_PROVIDER: node.providerType,
    ...(node.fallbackModel && { SWITCHYARD_AI_FALLBACK_MODEL: node.fallbackModel }),
    ...(anthropic ? { ANTHROPIC_BASE_URL: root } : { OPENAI_BASE_URL: v1 }),
  };
}

/** Review and apply both derive values from the stored node, never from a client-supplied env. */
export async function wireAiNode(
  node: AiNode, target: Target, options: { includeApiKey: boolean; revision?: string }, apiKey?: string,
): Promise<AiWirePreview> {
  const apply = options.revision !== undefined;
  const keyToWire = options.includeApiKey === true ? apiKey : undefined;
  if (options.includeApiKey && (!node.hasApiKey || !keyToWire || !/^[!-~]+$/.test(keyToWire) || keyToWire.includes("$"))) {
    throw new AiWireError("A stored key without variable expansion syntax is required to wire credentials.", 400);
  }
  try {
    const values = aiVariables(node);
    return await patchServiceEnvironment(target.serviceType, target.serviceId, node, apply, (source) => {
      const { variables: current, errors } = parseDotenvRaw(source);
      if (errors.length) throw new AiWireError("Fix the service's dotenv syntax in Variables before wiring.", 409);

      // Bind approval to the exact service, environment, node and proposed
      // credentials. Never return a guessable hash of a service's secrets.
      const secret = process.env.SWITCHYARD_SESSION_SECRET;
      if (!secret) throw new Error();
      const revision = createHmac("sha256", secret).update("switchyard/ai-wire/v1").update(JSON.stringify([
        process.env.DOKPLOY_URL, node.projectId, node.environmentId, node.id, target.serviceType, target.serviceId,
        source, values, keyToWire,
      ])).digest("base64url");
      if (apply && revision !== options.revision) {
        throw new AiWireError("The node or service changed. Preview the variables again.", 409);
      }

      for (const key of Object.keys(aiKeyBases) as (keyof typeof aiKeyBases)[]) {
        const base = aiKeyBases[key];
        if (!values[base]) continue;
        if (hasDuplicateAiBinding(source, key)) {
          throw new AiWireError(`Remove duplicate ${key} or ${base} declarations before wiring.`, 409);
        }
        if (keyToWire) {
          values[key] = aiKeyReference({ ...node, ...target }, key, values[base], keyToWire, current[key]);
        } else if (current[key] && current[base] !== values[base]) {
          throw new AiWireError(`Changing ${base} could send the existing ${key} to another endpoint. Replace the key or remove it in Variables first.`, 409);
        }
      }

      const variables: AiWirePreview["variables"] = [];
      let env = source;
      for (const [key, value] of Object.entries(values)) {
        const secret = Object.hasOwn(aiKeyBases, key);
        const action = !Object.hasOwn(current, key) ? "add" : current[key] === value ? "unchanged" : "update";
        if (action === "add") env = appendDotenvKey(env, key, value);
        if (action === "update") env = setDotenvValue(env, key, value);
        variables.push({ key, value: secret ? "••••••••" : value, action, secret });
      }
      return { result: { variables, revision }, env: env === source ? undefined : env };
    });
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof AiWireError) throw error;
    if (error instanceof PendingChangesError) throw new AiWireError(error.message, 503);
    if (error instanceof ReferenceVariableError) throw new AiWireError("Check the service's variable references before wiring.", 409);
    if (error && typeof error === "object" && "status" in error && error.status === 403) {
      throw new AiWireError("Access to this service was denied.", 403);
    }
    // Upstream and parser errors can quote raw environments and build secrets.
    throw new AiWireError("Could not access service variables. Check the service and your permissions, then refresh.", 503);
  }
}
