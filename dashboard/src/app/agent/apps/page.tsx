import { createHash } from "node:crypto";
import { Suspense } from "react";
import { unstable_rethrow } from "next/navigation";
import { cookies } from "next/headers";
import { openSession, SESSION_COOKIE } from "@/agent/lib/session";

import { rememberedAppNames } from "@/agent/lib/deployment-log-secrets";
import { currentAccount, loadWorkspace, type Account } from "@/agent/lib/dokploy";
import { buildServiceReferenceGraph } from "@/agent/lib/service-references";
import { redactServiceForClient } from "@/agent/lib/service-redaction";
import { ensureCollector } from "@/agent/lib/collector";
import { Workspace } from "@/agent/components/Workspace";
import { CantLoad } from "@/agent/components/CantLoad";
import { withVolumeSizes } from "@/agent/lib/volume-usage.server";

// Always fetch fresh state from Dokploy.
export const dynamic = "force-dynamic";

export default async function Page() {
  // Start the background metrics/logs collector on first workspace load. Lazy
  // singleton — safe to call on every request (see lib/collector.ts).
  ensureCollector();

  let result: Awaited<ReturnType<typeof loadWorkspace>>;
  let account: Account;
  try {
    [result, account] = await Promise.all([loadWorkspace(), currentAccount()]);
  } catch (e) {
    // Let framework control-flow errors (e.g. redirect to /login on an expired
    // session) propagate instead of rendering them as an error panel.
    unstable_rethrow(e);
    return <CantLoad error={e} what="Could not load your apps." />;
  }

  const session = openSession((await cookies()).get(SESSION_COOKIE)?.value);
  const userId = session
    ? createHash("sha256").update(session.email.trim().toLowerCase()).digest("hex")
    : null;
  const notificationScope = createHash("sha256").update(session?.email ?? "").digest("hex");
  const projects = await withVolumeSizes(result.projects, result.services);

  return (
    <main>
      <Suspense>
        <Workspace
          services={result.services.map(redactServiceForClient)}
          projects={projects}
          graph={buildServiceReferenceGraph(result.services, rememberedAppNames)}
          userId={userId}
          notificationScope={notificationScope}
          guest={account.guest}
        />
      </Suspense>
    </main>
  );
}
