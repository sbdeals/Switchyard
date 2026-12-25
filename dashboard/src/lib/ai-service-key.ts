import "server-only";
import type { AiScope } from "./ai-node";
import { openAiSecret, sealAiSecret } from "./ai-secret";
import { ReferenceVariableError } from "./reference-environment";
import { setVariable, variableValues } from "./shared-variables";

interface Destination extends AiScope {
  serviceType: string;
  serviceId: string;
}

export const aiKeyBases = {
  SWITCHYARD_AI_API_KEY: "SWITCHYARD_AI_BASE_URL",
  OPENAI_API_KEY: "OPENAI_BASE_URL",
  ANTHROPIC_API_KEY: "ANTHROPIC_BASE_URL",
} as const;
type Key = keyof typeof aiKeyBases;

const prefix = "${{switchyard-ai-key:";
const reference = /^\$\{\{switchyard-ai-key:([a-zA-Z0-9_-]+)}}$/;

function context(target: Destination, key: Key, base: string) {
  return JSON.stringify(["service", target.projectId, target.environmentId, target.serviceType, target.serviceId, key, base]);
}

/**
 * A write-only snapshot, like other wired variables. Editing/deleting the
 * node cannot silently rotate a deployed service's credentials. The Variables
 * editor receives only this opaque reference, including after a later edit.
 */
export function aiKeyReference(target: Destination, key: Key, base: string, secret: string, previous?: string) {
  const binding = context(target, key, base);
  const sealed = previous?.match(reference)?.[1];
  if (previous && sealed) {
    try {
      // Keep unchanged ciphertext stable for pending change detection.
      if (openAiSecret(sealed, binding) === secret) return previous;
    } catch { /* Explicit replacement is allowed even if the old key no longer opens. */ }
  }
  return prefix + sealAiSecret(secret, binding) + "}}";
}

/** Called only after resolving the target from the current user's project tree. */
export function materializeAiKeys(env: string, target: Destination): string {
  if (!env.includes(prefix)) return env;
  const variables = variableValues(env);
  for (const [key, value] of Object.entries(variables)) {
    if (!value.includes(prefix)) continue;
    try {
      const sealed = value.match(reference)?.[1];
      if (!sealed || !Object.hasOwn(aiKeyBases, key)) throw new Error();
      const name = key as Key;
      const binding = context(target, name, variables[aiKeyBases[name]]);
      env = setVariable(env, key, openAiSecret(sealed, binding));
    } catch {
      throw new ReferenceVariableError("This AI key does not match the service or endpoint. Remove it or wire the AI node again.");
    }
  }
  return env;
}
