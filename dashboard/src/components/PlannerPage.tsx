import { createHash } from "node:crypto";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { SessionExpiredBanner } from "@/lib/client-actions";
import { signInHref } from "@/lib/action-call";
import { verifySessionForRequest } from "@/lib/dokploy";
import { DashboardNav } from "./DashboardNav";
import { ErrorPanel } from "./ErrorPanel";
import { LogoutButton } from "./LogoutButton";

const sections = {
  "/fleet": {
    title: "Fleet mesh",
    description: "Map nodes and review who can reach each service. Changes stay in the planner until you apply the configuration yourself.",
  },
  "/migrations": {
    title: "Guided migrations",
    description: "Map services and rehearse a cutover. Dry runs never connect to your database or change traffic.",
  },
};

/** Verify the current session before rendering either studio, including sample data. */
export async function plannerPage(section: keyof typeof sections, render: (scope: string) => ReactNode) {
  const request = { headers: await headers() };
  let scope: string;
  try {
    const { session } = await verifySessionForRequest(request);
    // Namespace browser preferences like the workspace onboarding flow.
    // This is never used to authorize access to a server resource.
    const account = session.email.trim().toLowerCase();
    if (!account) throw new Error();
    scope = createHash("sha256").update(account).digest("hex");
  } catch (error) {
    if (error && typeof error === "object" && "status" in error && error.status === 401) {
      redirect(signInHref(section));
    }
    return (
      <>
        <LogoutButton />
        <ErrorPanel message="We couldn’t verify access to this workspace. Check your account and try again.">
          <a href={section} className="rounded-lg bg-[var(--color-brand-strong)] px-4 py-2 text-sm text-white">Retry</a>
        </ErrorPanel>
      </>
    );
  }
  return (
    <main className="mx-auto max-w-7xl px-4 pt-[max(5rem,env(safe-area-inset-top))] pb-24 sm:px-6 sm:pt-6">
      <LogoutButton />
      <SessionExpiredBanner />
      <DashboardNav current={section} />
      <header className="mb-6">
        <h1 className="text-2xl font-semibold tracking-tight">{sections[section].title}</h1>
        <p className="mt-1.5 max-w-3xl text-sm leading-relaxed text-[var(--color-fg-muted)]">
          {sections[section].description}
        </p>
      </header>
      {render(scope)}
    </main>
  );
}
