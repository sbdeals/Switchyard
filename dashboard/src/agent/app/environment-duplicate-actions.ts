"use server";

import { duplicateError, prepareEnvironmentDuplicate } from "@/agent/lib/environment-duplicate-server";
import type { DuplicateOptions, DuplicateSummary } from "@/agent/lib/environment-duplicate";
import { fail } from "@/agent/lib/session-action-error";

export async function preflightDuplicateEnvironmentAction(options: DuplicateOptions): Promise<
  { ok: true; summary: DuplicateSummary; fingerprint: string } | { ok: false; error: string }
> {
  try {
    const { summary, fingerprint } = await prepareEnvironmentDuplicate(options);
    return { ok: true, summary, fingerprint };
  } catch (error) {
    return fail(error, duplicateError(error));
  }
}
