"use server";

import { applyDeployOptions } from "../lib/dokploy";
import type { DeployOptionsRequest } from "../lib/deploy-options";
import type { ActionResult } from "./actions";
import { ReferenceVariableError } from "../lib/reference-environment";
import { PendingChangesError } from "../lib/pending-changes";
import { fail } from "../lib/session-action-error";

export async function deployOptionsAction(
  applicationId: string,
  input: DeployOptionsRequest
): Promise<ActionResult> {
  try {
    await applyDeployOptions(applicationId, input);
    return { ok: true };
  } catch (error) {
    return fail(error, error instanceof ReferenceVariableError || error instanceof PendingChangesError
      ? error.message : "Could not apply deployment option. Please try again.");
  }
}
