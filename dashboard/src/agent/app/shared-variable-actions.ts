"use server";

import { getSharedVariables, getSharedVariableKeys, saveSharedVariables } from "@/agent/lib/dokploy";
import { rememberSaved } from "@/agent/lib/gateway/typed";
import { ReferenceVariableError } from "@/agent/lib/reference-environment";
import { fail } from "@/agent/lib/session-action-error";
import type { SharedScope, SharedVariables, SharedVariableKeys } from "@/agent/lib/shared-variables";
import { keepOutsideChanges } from "@/agent/lib/variable-merge";

export async function getSharedVariablesAction(
  projectId: string,
  environmentId?: string
): Promise<{ ok: true; variables: SharedVariables } | { ok: false; error: string }> {
  try {
    return { ok: true, variables: await getSharedVariables(projectId, environmentId) };
  } catch (e) {
    return fail(e, "Could not load shared variables.");
  }
}

/** Names only for service reference pickers and Defined/Missing badges. */
export async function getSharedVariableKeysAction(
  projectId: string,
  environmentId?: string
): Promise<{ ok: true; keys: SharedVariableKeys } | { ok: false; error: string }> {
  try {
    return { ok: true, keys: await getSharedVariableKeys(projectId, environmentId) };
  } catch (e) {
    return fail(e, "Could not load shared variables.");
  }
}

/** `loaded` is the text that the editor started with: what changed elsewhere since then stays. */
export async function saveSharedVariablesAction(
  projectId: string,
  environmentId: string | undefined,
  scope: SharedScope,
  env: string,
  loaded?: string
): Promise<{ ok: true; env: string } | { ok: false; error: string }> {
  try {
    rememberSaved(scope === "project" ? projectId : environmentId ?? "", env, loaded);
    const next = loaded === undefined ? env
      : keepOutsideChanges(loaded, (await getSharedVariables(projectId, environmentId))[scope], env);
    await saveSharedVariables(projectId, environmentId, scope, next);
    return { ok: true, env: next };
  } catch (e) {
    return fail(e, e instanceof ReferenceVariableError ? e.message : "Could not save shared variables.");
  }
}
