import { unstable_rethrow } from "next/navigation";
import { safeNextPath } from "./deeplink";

/** Shared contract between the proxy and client-side action callers. */
export const SESSION_EXPIRED_MESSAGE = "Your session expired. Sign in again.";
export const OTHER_PAGE_MESSAGE =
  "Nothing was changed, because this request didn't come from a page of this dashboard. Open the dashboard and try again there. If you use a reverse proxy, check that it forwards the browser's origin information and the public Host header.";

export const PAGE_TOO_OLD_MESSAGE =
  "Switchyard was updated after you opened this page. Copy what you typed here, then reload the page.";

export type CallFailure = { ok: false; error: string; code?: "unauthenticated" };

/**
 * Whatever goes wrong comes back as a sentence for the form that asked. Thrown on, it would
 * take away the form and all that was typed into it. `unanswered`: what to say if nobody answers.
 */
export async function callAction<T>(
  action: () => Promise<T>,
  onSessionExpired: () => void,
  unanswered: string,
): Promise<T | CallFailure> {
  try {
    const result = await action();
    if (
      result && typeof result === "object" && "ok" in result && result.ok === false &&
      "code" in result && result.code === "unauthenticated"
    ) {
      onSessionExpired();
    }
    return result;
  } catch (error) {
    unstable_rethrow(error);
    const { name, message } = error instanceof Error ? error : new Error();
    if (message === SESSION_EXPIRED_MESSAGE) {
      onSessionExpired();
      return { ok: false, error: message, code: "unauthenticated" };
    }
    if (message === OTHER_PAGE_MESSAGE) return { ok: false, error: message };
    return { ok: false, error: name === "UnrecognizedActionError" ? PAGE_TOO_OLD_MESSAGE : unanswered };
  }
}

export function signInHref(nextPath: string): string {
  // Clear a locally valid but upstream-revoked cookie using main's expiry flow.
  return `/api/session/expired?next=${encodeURIComponent(safeNextPath(nextPath))}`;
}
