"use server";

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";

import { forgetOwner } from "@/agent/lib/core/owner";
import { Refusal } from "@/agent/lib/core/route";
import { safeNextPath } from "@/agent/lib/deeplink";
import { renewSystemKey, signInToDokploy, signOutOfDokploy, signUpToDokploy } from "@/agent/lib/dokploy";
import { DESKTOP } from "@/agent/lib/own-address";
import { addressHere, giveTicket, ownName } from "@/agent/lib/own-name";
import { PASSWORD_HINT, PASSWORD_PATTERN } from "@/agent/lib/password-rule";
import { SESSION_COOKIE, openSession } from "@/agent/lib/session";
import { dropSession, dropWaiting, finishSignIn, isOver, keepSession, keepTrusted, keepWaiting, trustedNow, waitingNow } from "@/agent/lib/two-step";

export interface LoginState {
  error?: string;
  /** What was typed and chosen, so that nobody has to do it again. */
  name?: string;
  email?: string;
  trust?: boolean;
  /** Dokploy itself doesn't answer. A copy brings it back, also without signing in. */
  broken?: boolean;
  /** Signed in. The browser goes on at Switchyard's own name and gets its cookie there (lib/own-address.ts). */
  go?: { name: string; ticket: string };
}

const tooMany = (e: unknown) => e instanceof Error && e.message.includes("(429)");
/** Said no, for a reason that lies with what was typed. Anything else is trouble of Dokploy's own. */
const refused = (e: unknown) => e instanceof Error && /\(4\d\d\)/.test(e.message);
const TOO_MANY = "Too many sign-ins in a short time. Wait a minute, then try again.";
const NO_ANSWER = "Dokploy, the program that runs your apps, doesn't answer. Wait a minute, then try again.";

/**
 * Sign into Dokploy with the user's credentials, seal the returned Dokploy
 * cookie inside our HttpOnly Switchyard session cookie, and land on the
 * workspace. The raw Dokploy cookie never reaches the browser. Shared tail of
 * both actions below. If Dokploy wants a code as well, the page asks for it.
 *
 * This file is the ONLY module the /login route imports for its Server Action
 * surface, so an unauthenticated POST to /login can reach nothing but these
 * actions.
 */
async function establishSession(email: string, password: string, form: FormData): Promise<LoginState> {
  let answer: Awaited<ReturnType<typeof signInToDokploy>>;
  try {
    answer = await signInToDokploy(email, password, await trustedNow());
  } catch (e) {
    if (tooMany(e)) return { error: TOO_MANY, email };
    // Deliberately vague — don't distinguish "no such user" from "bad password".
    return refused(e) ? { error: "That didn't work. Check your email and password.", email } : { error: NO_ANSWER, broken: true, email };
  }
  // The page follows a sign-in that is here already, and would never ask for the code. Any app can put one at localhost.
  if ((await cookies()).get(SESSION_COOKIE)) await dropSession();
  if ("session" in answer) return enter(answer, email, form);
  try {
    await keepWaiting({ pending: answer.pending, email });
  } catch {
    return { error: NO_SECRET };
  }
  return {};
}

const NO_SECRET = "Switchyard can't keep you signed in, because a secret of its own is missing. Type npx switchyard-cli up in a terminal on the computer it runs on, then try again.";

/** The code from the phone, or a spare one. */
async function secondStep(typed: string, trust: boolean, form: FormData): Promise<LoginState> {
  const waiting = await waitingNow();
  if (!waiting) {
    await dropWaiting();
    return { error: "That took more than ten minutes. Start again with your password." };
  }
  let answer: Awaited<ReturnType<typeof finishSignIn>>;
  try {
    answer = await finishSignIn(waiting, typed, trust);
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    if (isOver(e)) await dropWaiting();
    return { error: e.message, email: waiting.email, trust };
  }
  return enter(answer, waiting.email, form);
}

/** The name to go on at, if every app on this computer would get the cookie here. */
async function betterName(email: string): Promise<string | null> {
  const asked = await headers();
  const here = addressHere(asked);
  if (!here || DESKTOP.test(asked.get("user-agent") ?? "")) return null;
  const name = ownName(email);
  return here.hostname === name ? null : name;
}

async function enter({ session, trusted }: { session: string; trusted?: string }, email: string, form: FormData): Promise<LoginState> {
  let go: LoginState["go"];
  try {
    const name = await betterName(email);
    if (name) go = { name, ticket: giveTicket({ session, ...(trusted && { trusted }), email }) };
    else await keepSession(session, email);
  } catch {
    return { error: NO_SECRET };
  }
  if (trusted && !go) await keepTrusted(trusted);
  await dropWaiting();
  // Somebody may have removed Switchyard's own key in Dokploy. An owner's session can make a new one.
  void renewSystemKey(session).catch(() => undefined);
  if (go) return { go };
  // Outside the try/catch: redirect() throws NEXT_REDIRECT by design.
  redirect(safeNextPath(form.get("next")));
}

/** Sign in with the user's OWN Dokploy account: the password, and a code if Dokploy wants one. */
export async function loginAction(_prev: LoginState, formData: FormData): Promise<LoginState> {
  if (formData.has("again")) {
    const email = (await waitingNow())?.email;
    await dropWaiting();
    return email ? { email } : {};
  }
  if (formData.has("code")) return secondStep(String(formData.get("code")), formData.has("trust"), formData);
  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  if (!email || !password) {
    return { error: "Enter your email and password.", email };
  }
  return establishSession(email, password, formData);
}

/**
 * Create a Dokploy account, then sign straight in. On a fresh install the
 * first sign-up becomes the admin (same endpoint the CLI's terminal-guided
 * registration uses); once registration is closed Dokploy rejects it.
 */
export async function signupAction(_prev: LoginState, formData: FormData): Promise<LoginState> {
  const name = String(formData.get("name") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  const typed = { name, email };
  if (!name || !email || !password) {
    return { error: "Enter a name, email, and password.", ...typed };
  }
  if (!new RegExp(`^${PASSWORD_PATTERN}$`).test(password)) return { error: PASSWORD_HINT, ...typed };

  try {
    await signUpToDokploy(name, email, password);
  } catch (e) {
    if (tooMany(e)) return { error: TOO_MANY, ...typed };
    return {
      ...typed,
      error: refused(e)
        ? "That didn't work. There may be an owner already, or this email has an account. Sign in instead, or ask the owner to invite you."
        : NO_ANSWER,
    };
  }
  return establishSession(email, password, formData);
}

/** Until Dokploy has ended the session, a copy of the cookie is as good as before. */
async function signOutLater(dokployCookie: string): Promise<void> {
  for (const seconds of [5, 30, 120, 600, 2700]) {
    await new Promise((resolve) => { setTimeout(resolve, seconds * 1000).unref(); });
    if (await signOutOfDokploy(dokployCookie).then(() => true, () => false)) return;
  }
}

/** Revoke the user's Dokploy session, then clear the browser cookie even on failure. */
export async function logoutAction(): Promise<void> {
  const session = openSession((await cookies()).get(SESSION_COOKIE)?.value);
  if (session) forgetOwner(session);
  if (session?.dokployCookie) {
    try {
      await signOutOfDokploy(session.dokployCookie);
    } catch {
      // Neither upstream bodies nor thrown errors are safe to log with credentials.
      console.warn("[logout] Dokploy sign-out failed; clearing the local session anyway.");
      void signOutLater(session.dokployCookie);
    }
  }
  await dropSession();
  redirect("/login");
}
