import { Suspense } from "react";
import { redirect, unstable_rethrow } from "next/navigation";
import { CantLoad } from "@/agent/components/CantLoad";
import { Talk } from "@/agent/components/talk/Talk";
import { loadConversation } from "@/agent/lib/assistant/loaded";
import { isOwner } from "@/agent/lib/core/owner";
import { rememberedAppNames } from "@/agent/lib/deployment-log-secrets";
import { currentAccount, loadWorkspace } from "@/agent/lib/dokploy";
import { redactServiceForClient } from "@/agent/lib/service-redaction";
import { buildServiceReferenceGraph } from "@/agent/lib/service-references";
import { getYard } from "@/agent/lib/watch/yard";

export const dynamic = "force-dynamic";

export default async function TalkPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  // Links to an app from before the assistant lived on this page.
  if (typeof params.service === "string") {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (typeof value === "string") query.append(key, value);
      else value?.forEach((one) => query.append(key, one));
    }
    redirect(`/agent/apps?${query}`);
  }
  let account, workspace;
  try {
    [account, workspace] = await Promise.all([currentAccount(), loadWorkspace()]);
  } catch (error) {
    unstable_rethrow(error);
    return <CantLoad error={error} what="Could not load your apps." />;
  }
  // The assistant has the rights of the whole server, so it belongs to the owner.
  if (!isOwner(account)) redirect("/agent/apps");
  const { c } = params;
  return (
    <Suspense>
      <Talk
        initial={typeof c === "string" ? loadConversation(c) : null}
        yard={await getYard()}
        workspace={{
          services: workspace.services.map(redactServiceForClient),
          projects: workspace.projects,
          graph: buildServiceReferenceGraph(workspace.services, rememberedAppNames),
        }}
      />
    </Suspense>
  );
}
