"use server";

import { unstable_rethrow } from "next/navigation";
import { applyDeployOptions } from "../lib/dokploy";
import type { DeployOptionsRequest } from "../lib/deploy-options";
import type { ActionResult } from "./actions";
import { ReferenceVariableError } from "../lib/reference-environment";
import { PendingChangesError } from "../lib/pending-changes";

export async function deployOptionsAction(
  applicationId: string,
  input: DeployOptionsRequest
): Promise<ActionResult> {
  try {
    await applyDeployOptions(applicationId, input);
    return { ok: true };
  } catch (error) {
    unstable_rethrow(error);
    return { ok: false, error: error instanceof ReferenceVariableError || error instanceof PendingChangesError
      ? error.message : "Could not apply deployment option. Please try again." };
  }
}
