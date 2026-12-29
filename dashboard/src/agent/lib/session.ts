/** Both views open the same envelope, reject duplicate tokens and observe
 * the same sign-out time. Agent alone recognizes legacy key-only windows. */
import "server-only";
import { openSessionEnvelope, SESSION_MAX_AGE, type AgentSession } from "@/lib/session";
import { requestSessionToken } from "@/lib/session-cookie";
import { changeSettings, getSettings } from "./core/settings";

export {
  openSessionEnvelope as openSession,
  sealSession, SESSION_COOKIE, SESSION_MAX_AGE, type AgentSession as SwitchyardSession,
} from "@/lib/session";

export function sessionFromRequest(request: Request): AgentSession | null {
  return openSessionEnvelope(requestSessionToken(request.headers));
}

/** Invalidate older browser sessions, including those Dokploy overlooked. */
export function endSessionsOf(email: string): void {
  const { signedOut } = getSettings("signIn");
  const now = Date.now();
  const others = Object.entries(signedOut).filter(([, at]) => now - at < SESSION_MAX_AGE * 1000);
  changeSettings("signIn", { signedOut: { ...Object.fromEntries(others), [email.trim().toLowerCase()]: now } });
}
