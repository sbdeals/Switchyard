"use server";

import { revalidatePath } from "next/cache";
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
    return { ok: false, error: "Could not check auto URLs." };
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
    revalidatePath("/");
    return { ok: true, ...progress };
  } catch (error) {
    // A failed domain.update can have saved the hostname before Traefik failed.
    // Invalidate on uncertain writes too, including session expiry mid-repair.
    if (progress.updated || progress.serverIpUpdated || progress.failedDomainIds.length) revalidatePath("/");
    const expired = sessionExpiredResult(error);
    if (expired) return { ...progress, ...expired };
    unstable_rethrow(error);
    return { ok: false, ...progress,
      error: "Could not finish updating auto URLs. Check your Dokploy permissions and try again.",
    };
  }
}
