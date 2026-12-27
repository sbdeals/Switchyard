import "server-only";
import { createHash } from "node:crypto";
import { keepOutsideChanges } from "./variable-merge";
import type { AiScope } from "./ai-node";
import { openAiSecret, sealAiSecret } from "./ai-secret";
import { ReferenceVariableError } from "./reference-environment";
import { parseVariables, setVariable, variableValues } from "./shared-variables";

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

// An SDK and a dotenv editor may disagree about which duplicate wins.
// Never bind a credential to an ambiguous endpoint or credential slot.
export function hasDuplicateAiBinding(source: string, key: Key): boolean {
  const declarations = parseVariables(source);
  return [key, aiKeyBases[key]].some((name) => declarations.filter((entry) => entry.key === name).length > 1);
}

function context(target: Destination, key: Key, base: string) {
  return JSON.stringify(["service", target.projectId, target.environmentId, target.serviceType, target.serviceId, key, base]);
}

/**
 * A write-only snapshot, like other wired variables. Editing/deleting the
 * node cannot silently rotate a deployed service's credentials. Only the
 * server reads this sealed reference. The editor sees its revision below.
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

// Use the random, service-bound envelope for change detection. A revision
// cannot decrypt a key or be used to replay a previous version after rotation.
const revisionPrefix = "${{switchyard-ai-saved:";
export function aiEditorSource(source: string): string {
  return source.replace(/\$\{\{switchyard-ai-key:[a-zA-Z0-9_-]+}}/g, (sealed) =>
    revisionPrefix + createHash("sha256").update(sealed).digest("base64url") + "}}");
}

/** Merge on the same redacted representation the editor originally saw. */
export function mergeEditorSource(loaded: string | undefined, stored: string, edited: string): string {
  let next = loaded === undefined ? edited : keepOutsideChanges(loaded, aiEditorSource(stored), edited);
  if (!next.includes(revisionPrefix)) return next;
  const current = variableValues(stored);
  const proposed = variableValues(next);
  for (const key of Object.keys(aiKeyBases)) {
    if (reference.test(current[key] ?? "") && proposed[key] === aiEditorSource(current[key])) {
      next = setVariable(next, key, current[key]);
    }
  }
  if (next.includes(revisionPrefix)) {
    throw new ReferenceVariableError("The saved AI key changed or moved. Reload Variables or wire the AI node again.");
  }
  return next;
}

/** Called only after resolving the target from the current user's project tree. */
export function materializeAiKeys(env: string, target: Destination): string {
  if (!env.includes(prefix)) return env;
  const variables = variableValues(env);
  for (const { key, value } of parseVariables(env)) {
    if (value.includes(prefix) && (!Object.hasOwn(aiKeyBases, key) || hasDuplicateAiBinding(env, key as Key))) {
      throw new ReferenceVariableError("Use a single AI key and endpoint declaration for each provider.");
    }
  }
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
