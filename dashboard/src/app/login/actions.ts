"use server";

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";

import { safeNextPath } from "@/lib/deeplink";
import { signInToDokploy, signOutOfDokploy, signUpToDokploy } from "@/lib/dokploy";
import { Refusal } from "@/agent/lib/core/route";
import { forgetOwner } from "@/agent/lib/core/owner";
import { wayIn } from "@/agent/lib/core/way-header";
import { renewSystemKey } from "@/agent/lib/dokploy";
import {
  dropSession, dropWaiting, finishSignIn, isOver, keepTrusted, keepWaiting, trustedNow, waitingNow,
} from "@/agent/lib/two-step";
import { PASSWORD_HINT, PASSWORD_PATTERN } from "@/lib/password-rule";
import { SESSION_COOKIE, SESSION_MAX_AGE, openSession, sealSession } from "@/lib/session";
import { shouldSecureCookie } from "@/lib/session-cookie";

export interface LoginState {
  error?: string;
  codeFor?: string;
  trust?: boolean;
}

const tooMany = (e: unknown) => e instanceof Error && e.message.includes("(429)");
const TOO_MANY = "Dokploy got too many sign-ins in a short time. Wait a minute, then try again.";

async function cookieSecure(): Promise<boolean> {
  return shouldSecureCookie(
    (await headers()).get("x-forwarded-proto"),
    process.env.SWITCHYARD_ASSUME_HTTPS,
  );
}

/**
 * Sign into Dokploy with the user's credentials, seal the returned Dokploy
 * cookie inside our HttpOnly Switchyard session cookie, and land on the
 * workspace. The raw Dokploy cookie never reaches the browser. Shared tail of
 * both actions below.
 *
 * This file is the ONLY module the /login route imports for its Server Action
 * surface, so an unauthenticated POST to /login can reach nothing but these
 * actions.
 */
async function establishSession(email: string, password: string, nextPath: unknown): Promise<LoginState> {
  let answer: Awaited<ReturnType<typeof signInToDokploy>>;
  try {
    answer = await signInToDokploy(email, password, await trustedNow());
  } catch (e) {
    if (tooMany(e)) return { error: TOO_MANY };
    // Deliberately vague — don't distinguish "no such user" from "bad password".
    return { error: "Sign-in failed. Check your Dokploy email and password." };
  }

  if ("pending" in answer) {
    // No dashboard session until Dokploy accepts the second factor.
    try {
      if ((await cookies()).get(SESSION_COOKIE)) await dropSession();
      await keepWaiting({ pending: answer.pending, email });
      return { codeFor: email };
    } catch {
      return { error: "Server session secret is not configured. Contact your administrator." };
    }
  }
  return enter(answer, email, nextPath, !!answer.trusted);
}

async function secondStep(formData: FormData): Promise<LoginState> {
  const waiting = await waitingNow();
  if (!waiting || formData.has("again")) {
    await dropWaiting();
    return formData.has("again") ? {} : { error: "The code request expired. Sign in again with your password." };
  }
  const trust = formData.has("trust");
  let answer: Awaited<ReturnType<typeof finishSignIn>>;
  try {
    answer = await finishSignIn(waiting, String(formData.get("code") ?? ""), trust);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    if (isOver(error)) {
      await dropWaiting();
      return { error: error.message };
    }
    return { error: error.message, codeFor: waiting.email, trust };
  }
  return enter(answer, waiting.email, formData.get("next"), true);
}

async function enter(
  { session: dokployCookie, trusted }: { session: string; trusted?: string },
  email: string, nextPath: unknown, twoStep: boolean,
): Promise<LoginState> {
  let token: string;
  try {
    token = sealSession({ dokployCookie, email, iat: Date.now(), via: wayIn(await headers()) });
  } catch {
    return { error: "Server session secret is not configured. Contact your administrator." };
  }

  const store = await cookies();
  store.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_MAX_AGE,
    secure: await cookieSecure(),
  });

  if (trusted) await keepTrusted(trusted);
  await dropWaiting();
  // The installer may need a replacement key if its password alone no longer
  // works. The role and account are verified by Dokploy before any key is made.
  if (twoStep && email.trim().toLowerCase() === process.env.DOKPLOY_EMAIL?.trim().toLowerCase()) {
    void renewSystemKey(dokployCookie).catch(() => undefined);
  }
  // Outside the try/catch: redirect() throws NEXT_REDIRECT by design.
  redirect(safeNextPath(nextPath));
}

/** Sign in with the user's OWN Dokploy account. */
export async function loginAction(_prev: LoginState, formData: FormData): Promise<LoginState> {
  if (formData.has("code") || formData.has("again")) return secondStep(formData);
  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  if (!email || !password) {
    return { error: "Enter your Dokploy email and password." };
  }
  return establishSession(email, password, formData.get("next"));
}

/**
 * Create a Dokploy account, then sign straight in. On a fresh install the
 * first sign-up becomes the admin (same endpoint the CLI's terminal-guided
 * registration uses); once registration is closed Dokploy rejects it.
 */
export async function signupAction(_prev: LoginState, formData: FormData): Promise<LoginState> {
  if (formData.has("code") || formData.has("again")) return secondStep(formData);
  const name = String(formData.get("name") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  if (!name || !email || !password) {
    return { error: "Enter a name, email, and password." };
  }
  if (!new RegExp(`^${PASSWORD_PATTERN}$`).test(password)) return { error: PASSWORD_HINT };

  try {
    await signUpToDokploy(name, email, password);
  } catch (e) {
    if (tooMany(e)) return { error: TOO_MANY };
    const msg = e instanceof Error ? e.message : "";
    return {
      error: /\(4\d\d\)/.test(msg)
        ? "Dokploy rejected the sign-up — an account may already exist or registration is closed. Sign in instead, or ask your admin for an invite."
        : "Sign-up failed. Is Dokploy running and reachable?",
    };
  }
  return establishSession(email, password, formData.get("next"));
}

/** Revoke the user's Dokploy session, then clear the browser cookie even on failure. */
export async function logoutAction(): Promise<void> {
  const store = await cookies();
  const session = openSession(store.get(SESSION_COOKIE)?.value);
  if (session) {
    forgetOwner(session);
    try {
      await signOutOfDokploy(session.dokployCookie);
    } catch {
      // Neither upstream bodies nor thrown errors are safe to log with credentials.
      console.warn("[logout] Dokploy sign-out failed; clearing the local session anyway.");
    }
  }
  store.set(SESSION_COOKIE, "", {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: await cookieSecure(),
    maxAge: 0,
    expires: new Date(0),
  });
  redirect("/login");
}
