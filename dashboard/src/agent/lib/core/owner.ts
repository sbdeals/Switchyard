/**
 * Who may talk to the assistant and change what it may do.
 *
 * The assistant works with the rights of the whole server. Letting a member
 * who may only see one project talk to it would hand them everything else.
 */
import "server-only";
import { createHash } from "node:crypto";
import { cookies } from "next/headers";
import { canAdministerWorkspace } from "@/lib/workspace-access";
import { hasAuthStore } from "@/lib/dokploy-system-key";
import { apiSessionFailure, authorizationFailure } from "../api-auth";
import { accountForRequest, hasSystemCredentials, listMembers, withSystemSession, type Account } from "../dokploy";
import { openSession, SESSION_COOKIE, SESSION_MAX_AGE, sessionFromRequest, type SwitchyardSession } from "../session";
import { changeSettings, getSettings } from "./settings";

export const OWNERS_ONLY = "Only an owner or admin of this Switchyard can do this.";

export function isOwner(account: Pick<Account, "role">): boolean {
  return canAdministerWorkspace(account.role);
}

/** For route handlers: whoever is signed in, or the answer to send back. */
export async function personOrRefusal(request: Request): Promise<Account | Response> {
  try {
    return await accountForRequest(request);
  } catch (error) {
    return apiSessionFailure(error) ?? authorizationFailure(error);
  }
}

/** `lastKnown`: Dokploy doesn't answer, so this is what it said before. */
export type Known = Account & { lastKnown?: true };

/**
 * For route handlers: the owner, or the answer to send back. `lastKnown`: only for what makes Dokploy well again.
 * While it is broken, whoever it called an owner before may do that, too.
 */
export async function ownerOrRefusal(request: Request, { lastKnown = false } = {}): Promise<Known | Response> {
  const session = sessionFromRequest(request);
  const person = await personOrRefusal(request);
  if (person instanceof Response && person.status >= 500) return (lastKnown && lastKnownOwner(session)) || person;
  const owner = !(person instanceof Response) && isOwner(person) ? person : null;
  remember(session, owner);
  if (person instanceof Response || owner) return person;
  return Response.json({ error: OWNERS_ONLY, code: "forbidden" }, { status: 403, headers: { "Cache-Control": "no-store" } });
}

const idOf = ({ dokployKey, dokployCookie }: SwitchyardSession) => createHash("sha256").update(dokployKey ?? dokployCookie).digest("hex");

/** Written only when it changes, because it comes with every request. */
function remember(session: SwitchyardSession | null, owner: Pick<Account, "email"> | null): void {
  if (!session || (!owner && !hasAuthStore())) return;
  try {
    const { owners } = getSettings("signIn");
    const id = idOf(session);
    if (owners[id]?.email === owner?.email && (!owner || owners[id].since === session.iat)) return;
    const others = Object.entries(owners).filter(([one, { since }]) => one !== id && Date.now() - since < SESSION_MAX_AGE * 1000);
    changeSettings("signIn", { owners: Object.fromEntries([...others, ...(owner ? [[id, { email: owner.email, since: session.iat }]] : [])]) });
  } catch (error) {
    // Nobody is turned away because Switchyard can't write.
    console.warn("[owner]", error instanceof Error ? error.message : error);
  }
}

export const forgetOwner = (session: SwitchyardSession): void => remember(session, null);

/** Whoever lost the role and hasn't come back since would still count as an owner once Dokploy doesn't answer. */
export async function forgetFormerOwners(): Promise<void> {
  if (!hasSystemCredentials() || !Object.keys(getSettings("signIn").owners).length) return;
  const today = (await withSystemSession(listMembers)).filter(isOwner).map(({ email }) => email);
  // There always is one.
  if (!today.length) return;
  const { owners } = getSettings("signIn");
  const left = Object.entries(owners).filter(([, { email }]) => today.includes(email));
  if (left.length < Object.keys(owners).length) changeSettings("signIn", { owners: Object.fromEntries(left) });
}

/** Null: nobody Dokploy called an owner, or not with this session. */
export function lastKnownOwner(session: SwitchyardSession | null): Known | null {
  try {
    if (!session) return null;
    const owner = getSettings("signIn").owners[idOf(session)];
    if (!owner || owner.since !== session.iat || Date.now() - owner.since >= SESSION_MAX_AGE * 1000) return null;
    return { email: owner.email, name: "", role: "owner", lastKnown: true };
  } catch {
    return null;
  }
}

/** For pages, with what came of asking who is there. A clear no stays one. */
export async function lastKnownAfter(error: unknown): Promise<Known | null> {
  if (error instanceof Error && "status" in error && Number(error.status) < 500) return null;
  return lastKnownOwner(openSession((await cookies()).get(SESSION_COOKIE)?.value));
}
