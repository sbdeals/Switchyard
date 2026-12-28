import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";

import { safeNextPath } from "@/agent/lib/deeplink";
import { hasNoOwner } from "@/agent/lib/dokploy";
import { forPrograms, isOwnName, STAY } from "@/agent/lib/own-address";
import { addressHere } from "@/agent/lib/own-name";
import { SESSION_COOKIE, openSession } from "@/agent/lib/session";
import { trustedNow, waitingNow } from "@/agent/lib/two-step";
import { ThemeToggle } from "@/components/ThemeToggle";
import { LoginForm } from "./LoginForm";

// Reads the session cookie, so it must render per request.
export const dynamic = "force-dynamic";

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[]; expired?: string | string[]; stay?: string | string[] }>;
}) {
  const params = await searchParams;
  const nextPath = safeNextPath(params.next);
  // Already signed in? Skip the form. But whoever comes from the own name isn't: any app can put somebody else's sign-in at localhost.
  const store = await cookies();
  if (params.stay !== "1" && openSession(store.get(SESSION_COOKIE)?.value)) {
    redirect(nextPath);
  }
  const expired = params.expired === "1";
  // The password was right and a code is still missing. In a cookie, so that it survives a reload.
  const waiting = await waitingNow();
  // The browser keeps the password for localhost, and only there it can learn another name. But where it isn't asked for a code, it stays.
  const here = addressHere(await headers());
  if (here && isOwnName(here.hostname) && !waiting && !(await trustedNow())) {
    redirect(`${forPrograms(here.origin)}/login?${new URLSearchParams({ next: nextPath, ...(expired && { expired: "1" }) })}${STAY}`);
  }

  return (
    <main className="flex min-h-dvh items-center justify-center px-6 py-16 pl-[max(1.5rem,env(safe-area-inset-left))] pr-[max(1.5rem,env(safe-area-inset-right))] pt-[max(4rem,env(safe-area-inset-top))] pb-[max(4rem,env(safe-area-inset-bottom))]">
      <div className="fixed right-[max(1rem,env(safe-area-inset-right))] top-[max(1rem,env(safe-area-inset-top))] z-50">
        <ThemeToggle />
      </div>
      <div className="w-full max-w-sm">
        <LoginForm nextPath={nextPath} waiting={waiting?.email ?? null} expired={expired} first={!waiting && await hasNoOwner()} />
      </div>
    </main>
  );
}
