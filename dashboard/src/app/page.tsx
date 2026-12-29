import { createHash, randomUUID } from "node:crypto";
import { Suspense } from "react";
import { redirect, unstable_rethrow } from "next/navigation";
import { cookies } from "next/headers";
import { openSession, SESSION_COOKIE } from "@/lib/session";

import { rememberedAppNames } from "@/lib/deployment-log-secrets";
import { loadWorkspace } from "@/lib/dokploy";
import { buildServiceReferenceGraph } from "@/lib/service-references";
import { redactServiceForClient } from "@/lib/service-redaction";
import { ensureCollector } from "@/lib/collector";
import { Workspace } from "@/components/Workspace";
import { StartView } from "@/components/platform/StartView";
import { LogoutButton } from "@/components/LogoutButton";
import { DokployUnavailable } from "@/components/DokployUnavailable";
import { ErrorPanel } from "@/components/ErrorPanel";
import { redactErrorMessage } from "@/lib/error-redaction";
import { classifyWorkspaceError } from "@/lib/workspace-error";
import { withVolumeSizes } from "@/lib/volume-usage.server";

// Always fetch fresh state from Dokploy.
export const dynamic = "force-dynamic";

export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  // Start the background metrics/logs collector on first workspace load. Lazy
  // singleton — safe to call on every request (see lib/collector.ts).
  ensureCollector();

  // Only the home address follows the browser's preference. Keep existing
  // workspace links (service, tool, filters) and explicit visits intact.
  if (!Object.keys(await searchParams).length) {
    if (!openSession((await cookies()).get(SESSION_COOKIE)?.value)) redirect("/login");
    return <StartView />;
  }

  let result: Awaited<ReturnType<typeof loadWorkspace>>;
  try {
    result = await loadWorkspace();
  } catch (e) {
    // Let framework control-flow errors (e.g. redirect to /login on an expired
    // session) propagate instead of rendering them as an error panel.
    unstable_rethrow(e);
    const kind = classifyWorkspaceError(e);
    const scrubbedDetails = redactErrorMessage(e, "Could not load workspace.");
    if (kind === "unreachable") {
      return (
        <>
          <LogoutButton />
          <DokployUnavailable scrubbedDetails={scrubbedDetails} />
        </>
      );
    }

    const reference = randomUUID().slice(0, 8);
    console.error(`Workspace load failed (${reference}): ${scrubbedDetails}`);
    return (
      <>
        <LogoutButton />
        {/* For example, an account without an organization. "Sign out" above is its way out. */}
        <ErrorPanel message={kind === "auth" ? scrubbedDetails : undefined} reference={reference} scrubbedDetails={scrubbedDetails}>
          {/* Reload to retry the server-side workspace load. */}
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <a href="/?workspace=1" className="rounded-lg bg-[var(--color-brand-strong)] px-4 py-2 text-sm font-medium text-white hover:bg-[var(--color-brand-deep)]">
            Retry
          </a>
        </ErrorPanel>
      </>
    );
  }

  const session = openSession((await cookies()).get(SESSION_COOKIE)?.value);
  const userId = session
    ? createHash("sha256").update(session.email.trim().toLowerCase()).digest("hex")
    : null;
  const notificationScope = createHash("sha256").update(session?.email ?? "").digest("hex");
  const projects = await withVolumeSizes(result.projects, result.services);

  return (
    <main>
      <LogoutButton />
      <Suspense>
        <Workspace
          services={result.services.map(redactServiceForClient)}
          projects={projects}
          graph={buildServiceReferenceGraph(result.services, rememberedAppNames)}
          userId={userId}
          notificationScope={notificationScope}
        />
      </Suspense>
    </main>
  );
}
