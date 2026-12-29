"use server";

import { unstable_rethrow } from "next/navigation";
import type { AutoDomainStatus } from "../lib/auto-domains";
import { getAutoDomainStatus, repairAutoDomains, type AutoDomainRepairProgress } from "../lib/auto-domains-server";
import { sessionExpiredResult } from "../lib/session-action-error";

export async function getAutoDomainStatusAction(): Promise<
  { ok: true; status: AutoDomainStatus } | { ok: false; error: string; code?: "unauthenticated" }
> {
  try {
    return { ok: true, status: await getAutoDomainStatus() };
  } catch (error) {
    const expired = sessionExpiredResult(error);
    if (expired) return expired;
    unstable_rethrow(error);
    return { ok: false, error: "The addresses couldn't be checked." };
  }
}

export async function repairAutoDomainsAction(retryDomainIds: string[] = []): Promise<
  ({ ok: true } & AutoDomainRepairProgress) |
  ({ ok: false; error: string; code?: "unauthenticated" } & AutoDomainRepairProgress)
> {
  const progress: AutoDomainRepairProgress = {
    updated: 0, serverIpUpdated: false, composeNeedsDeploy: [], failedDomainIds: [],
  };
  try {
    await repairAutoDomains(progress, retryDomainIds);
    return { ok: true, ...progress };
  } catch (error) {
    const expired = sessionExpiredResult(error);
    if (expired) return { ...progress, ...expired };
    unstable_rethrow(error);
    return { ok: false, ...progress,
      error: "Not every address could be updated. Try again, and if that doesn't help, ask the owner to do it.",
    };
  }
}
