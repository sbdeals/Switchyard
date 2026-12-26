"use server";

import { unstable_rethrow } from "next/navigation";
import { getSharedVariables, getSharedVariableKeys, request, saveSharedVariables, type MountServiceType } from "@/lib/dokploy";
import { ReferenceVariableError } from "@/lib/reference-environment";
import { referenceCatalog } from "@/lib/reference-variables-server";
import type { ReferenceCatalog } from "@/lib/variable-references";
import type { SharedScope, SharedVariables, SharedVariableKeys } from "@/lib/shared-variables";
import { keepOutsideChanges } from "@/lib/variable-merge";

export async function getSharedVariablesAction(
  projectId: string,
  environmentId?: string
): Promise<{ ok: true; variables: SharedVariables } | { ok: false; error: string }> {
  try {
    return { ok: true, variables: await getSharedVariables(projectId, environmentId) };
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, error: "Could not load shared variables." };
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
    unstable_rethrow(e);
    return { ok: false, error: "Could not load shared variables." };
  }
}

export async function getReferenceCatalogAction(
  projectId: string, environmentId: string, type: MountServiceType, id: string,
): Promise<{ ok: true; catalog: ReferenceCatalog } | { ok: false; error: string }> {
  try {
    return { ok: true, catalog: await referenceCatalog(request, type, id, { projectId, environmentId }) };
  } catch (error) {
    unstable_rethrow(error);
    return { ok: false, error: "Could not check service references. Reopen Variables to retry." };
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
    const next = loaded === undefined ? env
      : keepOutsideChanges(loaded, (await getSharedVariables(projectId, environmentId))[scope], env);
    await saveSharedVariables(projectId, environmentId, scope, next);
    return { ok: true, env: next };
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, error: e instanceof ReferenceVariableError ? e.message : "Could not save shared variables." };
  }
}
