"use server";

import { unstable_rethrow } from "next/navigation";
import { sessionExpiredResult } from "@/agent/lib/session-action-error";
import { PortDiagnosisError, applyDetectedApplicationPort } from "@/agent/lib/runtime-port-diagnosis.server";
import type { ActionResult } from "./actions";

export async function applyDetectedApplicationPortAction(
  applicationId: string,
  domainId: string,
  port: number,
  expectedPort: number,
): Promise<ActionResult> {
  try {
    await applyDetectedApplicationPort(applicationId, domainId, port, expectedPort);
    return { ok: true };
  } catch (error) {
    const expired = sessionExpiredResult(error);
    if (expired) return expired;
    unstable_rethrow(error);
    return { ok: false, error: error instanceof PortDiagnosisError ? error.message : "Could not update the domain port." };
  }
}
