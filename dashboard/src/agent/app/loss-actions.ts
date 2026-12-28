"use server";

import { unstable_rethrow } from "next/navigation";
import { loadWorkspace } from "@/agent/lib/dokploy";
import { lossOnPage } from "@/agent/lib/gateway/losing";
import { forSeveral, type Change } from "@/agent/lib/loss";
import { sessionExpiredResult } from "@/agent/lib/session-action-error";

export type LossResult = { ok: true; loses: Record<string, string> } | { ok: false; error: string };

/** What each of these services would lose, in words. The ones that lose nothing are left out. */
export async function whatGetsLostAction(serviceIds: string[], change: Change): Promise<LossResult> {
  try {
    const services = (await loadWorkspace()).services.filter(({ id }) => serviceIds.includes(id));
    const loses: Record<string, string> = {};
    await forSeveral(services, async (service) => {
      const words = await lossOnPage(service, change);
      if (words) loses[service.id] = words;
    });
    return { ok: true, loses };
  } catch (error) {
    const expired = sessionExpiredResult(error);
    if (expired) return expired;
    unstable_rethrow(error);
    return { ok: false, error: "Nothing was changed, because Switchyard couldn't look at what would get lost. Please try again." };
  }
}
