import "server-only";
import { createHash } from "node:crypto";
import { openSession, SESSION_MAX_AGE } from "../../session";
import { requestSessionToken } from "../../session-cookie";
import { forbidden } from "../errors";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export function accountScope(actor: string, organizationId?: string) {
  if (!actor) forbidden();
  return digest(JSON.stringify([process.env.DOKPLOY_URL, organizationId, actor]));
}

// Next can load login, request handlers and instrumentation as separate bundles.
// Only the current sealed cookie is held in memory. Schedules never contain it.
interface Credential { token: string; expires: number }
const runtime = globalThis as typeof globalThis & {
  __switchyardTaskSessions?: Map<string, Credential>;
  __switchyardTaskSignOuts?: Map<string, number>;
};
const credentials = runtime.__switchyardTaskSessions ??= new Map<string, Credential>();
const signedOut = runtime.__switchyardTaskSignOuts ??= new Map<string, number>();

function expire(now: number) {
  for (const [key, value] of credentials) if (value.expires <= now) credentials.delete(key);
  for (const [key, expires] of signedOut) if (expires <= now) signedOut.delete(key);
}

export function rememberTaskSession(actor: string, organizationId: string | undefined, request: Request): void {
  const token = requestSessionToken(request.headers);
  const session = openSession(token);
  if (!token || !session) return;
  expire(Date.now());
  if (signedOut.has(digest(token))) return;
  const key = accountScope(actor, organizationId);
  const expires = session.iat + SESSION_MAX_AGE * 1000;
  if ((credentials.get(key)?.expires ?? 0) <= expires) credentials.set(key, { token, expires });
}

/** An interactive request started before logout can finish after it. Retain
 * only the digest through the original expiry to prevent re-registration. */
export function forgetTaskSession(token: string, issuedAt: number) {
  expire(Date.now());
  signedOut.set(digest(token), issuedAt + SESSION_MAX_AGE * 1000);
  for (const [key, value] of credentials) if (value.token === token) credentials.delete(key);
}

export function taskToken(scope: string) {
  const credential = credentials.get(scope);
  if (!credential) return;
  if (credential.expires > Date.now()) return credential.token;
  credentials.delete(scope);
}

export function dropTaskToken(scope: string, token: string) {
  if (credentials.get(scope)?.token === token) credentials.delete(scope);
}

export function taskSessionCurrent(actor: string, organizationId: string | undefined, request: Request): boolean {
  const token = requestSessionToken(request.headers);
  return !!token && taskToken(accountScope(actor, organizationId)) === token;
}
