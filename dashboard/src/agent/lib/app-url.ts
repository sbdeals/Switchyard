/**
 * The address of an app as a person types it.
 *
 * On a server the router listens on the usual ports, so the name is enough. On
 * a Mac or Windows computer those ports often belong to something else, and the
 * installer picks another one. It says so in SWITCHYARD_APPS_PORT, and the
 * layout hands it to the pages.
 */
import type { AppDomain } from "./dokploy";

export function appsPort(): string {
  const port = typeof document === "undefined"
    ? process.env.SWITCHYARD_APPS_PORT
    : document.getElementById("agent-view")?.dataset.appsPort;
  return /^\d{2,5}$/.test(port ?? "") && port !== "80" ? port! : "";
}

export function appUrl({ https, host, path }: Pick<AppDomain, "https" | "host"> & Partial<Pick<AppDomain, "path">>): string {
  const port = https ? "" : appsPort();
  return `${https ? "https" : "http"}://${host}${port && `:${port}`}${path && path !== "/" ? path : ""}`;
}
