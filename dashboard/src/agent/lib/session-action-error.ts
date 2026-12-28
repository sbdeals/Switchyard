import { unstable_rethrow } from "next/navigation";
import { isRedirectError } from "next/dist/client/components/redirect-error";
import { getURLFromRedirectError } from "next/dist/client/components/redirect";
import { SESSION_EXPIRED_MESSAGE, type CallFailure } from "./action-call";

/** Only auth redirects become recoverable action results; other control flow propagates. */
export function sessionExpiredResult(error: unknown): CallFailure | null {
  if (!isRedirectError(error)) return null;
  const path = getURLFromRedirectError(error);
  if (path !== "/login" && path !== "/api/session/expired" && path !== "/login?expired=1") return null;
  return { ok: false, error: SESSION_EXPIRED_MESSAGE, code: "unauthenticated" };
}

/** What an action answers when something went wrong. An ended session is an answer too: sent to the sign-in page, somebody would lose what he has typed. */
export function fail(error: unknown, sentence = error instanceof Error ? error.message : String(error)): CallFailure {
  const expired = sessionExpiredResult(error);
  if (expired) return expired;
  unstable_rethrow(error);
  return { ok: false, error: sentence };
}
