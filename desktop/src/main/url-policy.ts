import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function isHttpUrl(url: URL | null): url is URL {
  return Boolean(
    url &&
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password,
  );
}

/** Only the bundled document, with no query or fragment, may drive the app. */
export function isStatusViewUrl(url: string, statusFilePath: string): boolean {
  try {
    const target = new URL(url);
    const targetPath = resolve(fileURLToPath(target));
    return (
      targetPath === resolve(statusFilePath) &&
      target.href === pathToFileURL(targetPath).href
    );
  } catch {
    return false;
  }
}

export function navigationDecision(
  url: string,
  statusFilePath: string,
  dashboardUrl?: string,
): "allow" | "external" | "deny" {
  if (isStatusViewUrl(url, statusFilePath)) return "allow";
  const target = parseUrl(url);
  if (!isHttpUrl(target)) return "deny";
  const dashboard = dashboardUrl ? parseUrl(dashboardUrl) : null;
  return isHttpUrl(dashboard) && target.origin === dashboard.origin ? "allow" : "external";
}

/** "Keep editing" cancels navigation to the update screen with ERR_ABORTED. */
export function shouldShowStatusOnLoadFailure(view: "dashboard" | "status", code: number): boolean {
  return view === "dashboard" && code !== -3;
}

/**
 * The dashboard's page to open after a new sign-in, if `url` is where it goes when its
 * session has ended. Null for all other pages, also for the sign-in page after "Sign out".
 */
export function pageAfterSignIn(url: string, dashboardUrl?: string): string | null {
  const target = parseUrl(url);
  const dashboard = dashboardUrl ? parseUrl(dashboardUrl) : null;
  if (!target || !dashboard || target.origin !== dashboard.origin) return null;
  const next = target.searchParams.get("next");
  if (target.pathname !== "/api/session/expired"
    && !(target.pathname === "/login" && (next !== null || target.searchParams.has("expired")))) return null;
  const page = next === null ? null : URL.parse(next, dashboard.href);
  return page?.origin === dashboard.origin ? page.href : dashboard.href;
}

/** Voice is available only while the window is showing the local Agent UI. */
export function isAgentPage(url: string, dashboardUrl?: string): boolean {
  const page = parseUrl(url);
  const dashboard = dashboardUrl ? parseUrl(dashboardUrl) : null;
  return isHttpUrl(page) && isHttpUrl(dashboard) && page.origin === dashboard.origin &&
    (page.pathname === "/agent" || page.pathname.startsWith("/agent/"));
}

/** The dashboard may request audio only. Plain-text copy buttons also work in the status view. */
export function permissionDecision(
  permission: string,
  requestingUrl: string,
  statusFilePath: string,
  dashboardUrl?: string,
  media: readonly (string | undefined)[] = [],
): boolean {
  const microphone = permission === "media" && media.length > 0 && media.every((type) => type === "audio");
  return (
    (permission === "clipboard-sanitized-write" || (microphone && !isStatusViewUrl(requestingUrl, statusFilePath))) &&
    navigationDecision(requestingUrl, statusFilePath, dashboardUrl) === "allow"
  );
}

/** Frame identity prevents other windows and subframes from using privileged IPC. */
type FrameLike = { url: string; processId?: number; routingId?: number };

function sameFrame(a: FrameLike, b: FrameLike): boolean {
  if (a === b) return true;
  // Electron normally hands out one WebFrameMain wrapper per frame; fall back to
  // its stable identifiers rather than relying on object identity alone.
  return (
    typeof a.processId === "number" &&
    typeof a.routingId === "number" &&
    a.processId === b.processId &&
    a.routingId === b.routingId
  );
}

/** Only the active Settings page on this installation can use the Windows updater. */
export function isUpdateSettingsFrame(
  sender: FrameLike | null | undefined,
  main: FrameLike | undefined,
  dashboardUrl: string,
): boolean {
  return !!sender && !!main && sameFrame(sender, main) && sender.url === main.url && isUpdateSettingsPage(sender.url, dashboardUrl);
}

export function isUpdateSettingsPage(url: string, dashboardUrl: string): boolean {
  const page = parseUrl(url);
  return isHttpUrl(page) && page.protocol === "http:" && page.hostname === "127.0.0.1"
    && page.origin === dashboardUrl && page.pathname === "/agent/settings";
}

export function isTrustedIpcSender(
  senderFrame: FrameLike | null | undefined,
  mainFrame: FrameLike | undefined,
  statusFilePath: string,
): boolean {
  return Boolean(
    senderFrame &&
      mainFrame &&
      sameFrame(senderFrame, mainFrame) &&
      isStatusViewUrl(senderFrame.url, statusFilePath),
  );
}
