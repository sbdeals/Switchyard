import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { platformActor } from "@/lib/platform/api";
import { SessionExpiredBanner } from "@/lib/client-actions";
import { LogoutButton } from "../LogoutButton";
import { destinations, type PlatformPath } from "./destinations";
import { PlatformNav } from "./PlatformNav";

export async function PlatformPage({ path, children, siteDirectory = false }: {
  path: Exclude<PlatformPath, "/">;
  children: React.ReactNode;
  siteDirectory?: boolean;
}) {
  // Forward only the cookie to the same request-bound guard as the APIs.
  // No outbound request is made to this synthetic URL.
  const cookie = (await headers()).get("cookie") ?? "";
  const actor = await platformActor(
    new Request("https://dashboard.invalid" + path, { headers: { cookie } }),
    path === "/stacks" ? "catalog" : path === "/publisher" && siteDirectory ? "site-directory" : "manage",
  );
  if (actor instanceof Response && actor.status === 401) {
    redirect("/api/session/expired?next=" + encodeURIComponent(path));
  }
  const { icon: Icon, title } = destinations[path];
  return (
    <div className="sy-platform mx-auto max-w-7xl px-4 pb-20 pt-[max(5rem,env(safe-area-inset-top))] sm:px-6 sm:pt-[max(1rem,env(safe-area-inset-top))]">
      <a className="sr-only focus:not-sr-only" href="#platform-main">Skip to content</a>
      <LogoutButton />
      <SessionExpiredBanner />
      <PlatformNav path={path} />
      <main id="platform-main" tabIndex={-1} className={path === "/devices" ? "mx-auto max-w-[60rem] pt-1 sm:pt-6" : undefined}>
        {path === "/devices" ? <h1 className="mb-5 text-3xl font-semibold tracking-tight sm:mb-7 sm:text-4xl">{title}</h1> :
        <h1 className="mb-5 flex items-center gap-3 text-xl font-semibold tracking-tight">
          <span className="rounded-lg bg-brand-soft p-2 text-violet"><Icon aria-hidden="true" className="size-5" /></span>
          {title}
        </h1>}
        {actor instanceof Response
          ? <p className="sy-card" role="alert">{actor.status === 403
            ? "An owner or administrator can open this area. Ask your team for access."
            : "We could not reach your workspace. Try again in a moment."}</p>
          : <>
            {path !== "/stacks" && path !== "/devices" && !process.env.SWITCHYARD_STORE_URL && (
              <p className="mb-4 rounded-lg border border-border-strong p-3 text-sm text-warn">
                {path === "/publisher"
                  ? "Publisher checks and history are temporary. Site access plans use the dashboard data folder."
                  : "Temporary storage is active. Settings, keys and history will be lost when this server restarts."}
              </p>
            )}
            {children}
          </>}
      </main>
    </div>
  );
}
