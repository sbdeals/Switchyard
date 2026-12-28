/**
 * Signing in with the password and a code from the phone.
 *
 * Dokploy checks the codes. This says in plain words what came of it, counts
 * the tries, and keeps what belongs to signing in in sealed cookies, so that
 * the browser never holds one of Dokploy's own.
 */
import "server-only";
import { cookies, headers } from "next/headers";
import { renderSVG } from "uqr";
import { recordActivity } from "./core/activity";
import { Refusal } from "./core/route";
import { changeSettings, getSettings } from "./core/settings";
import { open, seal } from "./core/vault";
import { wayIn } from "./core/way-header";
import { isGoodOn, type Way } from "./core/ways";
import { askAuth, renewSystemKey, signInToDokploy, signOutOfDokploy, sortCookies, systemKeyWorks, type AuthAnswer, type SignIn } from "./dokploy";
import { endSessionsOf, SESSION_COOKIE, SESSION_MAX_AGE, sealSession, type SwitchyardSession } from "./session";
import { shouldSecureCookie } from "./session-cookie";

// --- cookies -----------------------------------------------------------------

/** Between the password and the code. Dokploy waits ten minutes for it, too. */
const WAITING = "switchyard_code";
const WAITING_SECONDS = 600;
/** A browser that isn't asked for a code. */
const TRUSTED = "switchyard_trusted";
const TRUSTED_SECONDS = 30 * 24 * 3600;
/** Only the sign-in page needs those two. */
const SIGN_IN_PAGE = "/login";

/** The password was right, now the code is needed. */
export interface Waiting { pending: string; email: string }

async function put(name: string, value: string, path: string, maxAge: number): Promise<void> {
  const secure = shouldSecureCookie((await headers()).get("x-forwarded-proto"), process.env.SWITCHYARD_ASSUME_HTTPS);
  (await cookies()).set(name, value, { httpOnly: true, sameSite: "lax", path, maxAge, secure, ...(maxAge === 0 ? { expires: new Date(0) } : {}) });
}

/** Whatever is kept here is only good on the way on which it was given. */
const wayHere = async (): Promise<Way | undefined> => wayIn(await headers());

export async function keepSession(dokployCookie: string, email: string): Promise<void> {
  await put(SESSION_COOKIE, sealSession({ dokployCookie, email, via: await wayHere() }), "/", SESSION_MAX_AGE);
}
export const dropSession = () => put(SESSION_COOKIE, "", "/", 0);

/** Sealed under the cookie's name, so that none can be used in the place of another. */
const sealed = async (name: string, value: object) => seal(name, JSON.stringify({ ...value, at: Date.now(), via: await wayHere() }));
function opened<T>(name: string, token: string | undefined, seconds: number, way: Way | undefined): (T & { at: number }) | null {
  const text = token ? open(name, token) : null;
  const value = text ? (JSON.parse(text) as T & { at: number; via?: Way }) : null;
  return value && Date.now() - value.at < seconds * 1000 && isGoodOn(value.via, way) ? value : null;
}

export const keepWaiting = async (waiting: Waiting) => put(WAITING, await sealed(WAITING, waiting), SIGN_IN_PAGE, WAITING_SECONDS);
export const openWaiting = (token: string | undefined, way?: Way): Waiting | null => opened<Waiting>(WAITING, token, WAITING_SECONDS, way);
export const waitingNow = async (): Promise<Waiting | null> => openWaiting((await cookies()).get(WAITING)?.value, await wayHere());
export async function dropWaiting(): Promise<void> {
  if ((await cookies()).get(WAITING)) await put(WAITING, "", SIGN_IN_PAGE, 0);
}

export const keepTrusted = async (trusted: string) => put(TRUSTED, await sealed(TRUSTED, { trusted }), SIGN_IN_PAGE, TRUSTED_SECONDS);
export function openTrusted(token: string | undefined, way?: Way): string | undefined {
  const value = opened<{ trusted: string }>(TRUSTED, token, TRUSTED_SECONDS, way);
  // Without Switchyard's own notes nobody is trusted, but everybody can still sign in.
  try { return value && value.at > getSettings("signIn").trustedSince ? value.trusted : undefined; } catch { return undefined; }
}
export const trustedNow = async (): Promise<string | undefined> => openTrusted((await cookies()).get(TRUSTED)?.value, await wayHere());

/** From now on every browser is asked for a code. Dokploy itself would go on trusting them, even after turning it off and on. */
const forgetTrusted = () => changeSettings("signIn", { trustedSince: Date.now(), owners: {} });

// --- codes -------------------------------------------------------------------

/** Dokploy's rules: five tries for each password, and after ten wrong codes in a row a pause. */
const TRIES = 5;
const TRIES_IN_A_ROW = 10;
const PAUSE_MS = 15 * 60_000;

/** This sign-in is over: only the password helps further. */
const over = (why: string, status?: number): Refusal => Object.assign(new Refusal(why, status), { over: true });
export const isOver = (refusal: Refusal): boolean => "over" in refusal;

const g = globalThis as unknown as { __switchyardWrongCodes?: Map<string, { count: number; at: number }> };
const wrongCodes = (): Map<string, { count: number; at: number }> => {
  const all = (g.__switchyardWrongCodes ??= new Map());
  for (const [who, { at }] of all) if (Date.now() - at > PAUSE_MS) all.delete(who);
  return all;
};
function countWrong(who: string): number {
  const count = (wrongCodes().get(who)?.count ?? 0) + 1;
  wrongCodes().set(who, { count, at: Date.now() });
  return count;
}

const AWAY = "Dokploy doesn't answer right now. Try again in a minute.";
const FAST = "That was a bit fast. Wait ten seconds, then try again.";
const WRONG_PASSWORD = "That isn't your password.";
const PAUSED = "Too many wrong codes. To keep strangers out, no code is accepted for 15 minutes.";
const FIFTH = "That was the fifth wrong code. Start again with your password, and you get five more.";

/** Six digits come from the phone, ten characters are a spare code. Pasted ones bring spaces along. */
function readCode(typed: string): { path: string; code: string } {
  const plain = typed.replace(/[^A-Za-z0-9]/g, "");
  if (/^\d{6}$/.test(plain)) return { path: "verify-totp", code: plain };
  if (plain.length === 10) return { path: "verify-backup-code", code: `${plain.slice(0, 5)}-${plain.slice(5)}` };
  throw new Refusal("A code from your phone has six digits. A spare code looks like a1B2c-D3e4F.");
}

const TEN = 10;
/** Somebody may have used one at Dokploy's own page as well, so it is never more than that. */
export const spareLeft = (email: string): number => Math.max(0, TEN - (getSettings("signIn").spareUsed[email] ?? 0));

/** Null: these are ten new ones. Nobody is kept out because this couldn't be written down. */
function countSpare(email: string, used: 1 | null): void {
  try {
    const { spareUsed } = getSettings("signIn");
    changeSettings("signIn", { spareUsed: { ...spareUsed, [email]: used === null ? 0 : (spareUsed[email] ?? 0) + used } });
  } catch (error) {
    console.warn("[sign-in] It couldn't be written down that a spare code was used.", error instanceof Error ? error.message : error);
  }
}

const isWrongCode = ({ code }: AuthAnswer) => code === "INVALID_CODE" || code === "INVALID_BACKUP_CODE";

function wrongCode({ code }: AuthAnswer, left: number): Refusal {
  const what = code === "INVALID_BACKUP_CODE" ? "That spare code isn't right, or it was used before."
    : left > 2 ? "That code isn't right. Use the one your phone shows now." : "That isn't the right code either. Check that your phone's clock is right.";
  return new Refusal(`${what} You have ${left === 1 ? "one try" : `${left} tries`} left.`);
}

async function ask(path: string, payload: Record<string, unknown>, cookie: string): Promise<AuthAnswer> {
  try {
    return await askAuth(`/api/auth/two-factor/${path}`, payload, cookie);
  } catch {
    throw new Refusal(AWAY, 502);
  }
}

/** For everything Dokploy may say besides a wrong code. */
function otherwise({ status, code }: AuthAnswer): Refusal {
  if (code === "INVALID_PASSWORD") return new Refusal(WRONG_PASSWORD);
  if (code === "ACCOUNT_TEMPORARILY_LOCKED") return over(`${PAUSED} Then start again with your password.`, 429);
  if (code === "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE") return over(FIFTH);
  if (code === "INVALID_TWO_FACTOR_COOKIE") return over("That took more than ten minutes. Start again with your password.");
  if (code === "TOTP_NOT_ENABLED") return over("Two-step sign-in was changed in the meantime. Start again with your password.");
  if (status === 429) return new Refusal(FAST, 429);
  return new Refusal("Dokploy couldn't check that. Try again, and if it stays like this, do what is written for a lost phone.", 502);
}

/** The second step of signing in, with a code from the phone or a spare code. */
export async function finishSignIn({ pending, email }: Waiting, typed: string, trustDevice: boolean): Promise<{ session: string; trusted?: string }> {
  const { path, code } = readCode(typed);
  const answer = await ask(path, { code, trustDevice }, pending);
  const { session, trusted, pending: challenge } = sortCookies(answer.cookies);
  if (answer.status === 200 && session && !challenge) {
    wrongCodes().delete(pending);
    wrongCodes().delete(email);
    if (path === "verify-backup-code") {
      countSpare(email, 1);
      const left = spareLeft(email);
      try {
        recordActivity({ actor: { kind: "system", name: "Switchyard" }, action: "sign-in.spare-code", title: `Somebody signed in with a spare code. ${left ? `${left} ${left === 1 ? "is" : "are"} left` : "None is left"}`, detail: `Account: ${email}`, result: "done" });
      } catch {}
    }
    return { session, trusted };
  }
  if (!isWrongCode(answer)) throw otherwise(answer);
  const inARow = countWrong(email);
  const left = Math.min(TRIES - countWrong(pending), TRIES_IN_A_ROW - inARow);
  if (left > 0) throw wrongCode(answer, left);
  if (inARow < TRIES_IN_A_ROW) throw over(FIFTH);
  wrongCodes().delete(email);
  throw over(`${PAUSED} Then start again with your password.`, 429);
}

// --- turning it on and off ---------------------------------------------------

/**
 * Whoever changes this must be signed in at Dokploy itself. The desktop app's window has only a key,
 * so it signs in here with what was typed.
 */
async function signInAgain({ email }: SwitchyardSession, password: string, typed?: string): Promise<string> {
  let answer: SignIn;
  try {
    answer = await signInToDokploy(email, password);
  } catch (error) {
    const status = /\((\d+)\)/.exec(String(error))?.[1];
    throw status === "401" ? new Refusal(WRONG_PASSWORD) : status === "429" ? new Refusal(FAST, 429) : new Refusal(AWAY, 502);
  }
  if ("session" in answer) return answer.session;
  if (!typed) throw new Refusal("For this, sign out first, and sign in with your password and a code.", 409);
  return (await finishSignIn({ pending: answer.pending, email }, typed, false)).session;
}

/** What Switchyard does by itself would stop as well, if it had only the password. */
async function makeSureOfOwnKey(session: string): Promise<void> {
  await renewSystemKey(session).catch(() => undefined);
  if (!(await systemKeyWorks())) {
    throw new Refusal("Switchyard has no working key of its own for Dokploy yet, so its copies and your assistant would be locked out as well. Nothing was turned on. Try again in a minute.", 409);
  }
}

async function withPassword(path: string, payload: { password: string; issuer?: string }, session: string): Promise<AuthAnswer> {
  const answer = await ask(path, payload, session);
  if (answer.status !== 200) throw otherwise(answer);
  return answer;
}

/** The picture for the phone, and the same as an address and as a key to type. Nothing is on until a code from the phone was right. */
export async function startTwoStep(from: SwitchyardSession, password: string): Promise<{ picture: string; address: string; key: string; spareCodes: string[] }> {
  const session = from.dokployCookie || (await signInAgain(from, password));
  // The code from the phone has to come with the same one.
  if (!from.dokployCookie) await keepSession(session, from.email);
  await makeSureOfOwnKey(session);
  const { body } = await withPassword("enable", { password, issuer: "Switchyard" }, session);
  countSpare(from.email, null);
  const address = String(body.totpURI);
  const key = new URL(address).searchParams.get("secret") ?? "";
  return { picture: renderSVG(address, { border: 2 }), address, key: key.replace(/(.{4})(?=.)/g, "$1 "), spareCodes: body.backupCodes as string[] };
}

/** Returns the session to go on with: Dokploy ends the old one. */
export async function confirmTwoStep(session: string, email: string, typed: string): Promise<string> {
  const { path, code } = readCode(typed);
  if (path !== "verify-totp") throw new Refusal("Type the six digits your phone shows now.");
  await makeSureOfOwnKey(session);
  const answer = await ask(path, { code }, session);
  if (isWrongCode(answer)) throw new Refusal("That code isn't right. Use the one your phone shows now, and check that your phone's clock is right.");
  if (answer.status !== 200) throw otherwise(answer);
  const now = sortCookies(answer.cookies).session ?? session;
  // Whoever came in with the password alone needs a code from now on.
  await endOthers(now, email).catch(() => console.warn("[sign-in] Two-step sign-in is on, but who was signed in elsewhere still is."));
  return now;
}

/** With the password and a code. */
export async function endTwoStep(from: SwitchyardSession, password: string, typed: string): Promise<string> {
  const session = from.dokployCookie || (await signInAgain(from, password, typed));
  if (from.dokployCookie) await checkBoth(session, from.email, password, typed);
  const { cookies: set } = await withPassword("disable", { password }, session);
  forgetTrusted();
  return sortCookies(set).session ?? session;
}

/** Dokploy doesn't limit the tries of somebody who is signed in, so that is done here. */
async function checkBoth(session: string, email: string, password: string, typed: string): Promise<void> {
  const who = `off ${email}`;
  if ((wrongCodes().get(who)?.count ?? 0) >= TRIES) throw new Refusal(PAUSED, 429);
  const { path, code } = readCode(typed);
  // Only to see whether the password is right: a spare code works once, and shouldn't be used up for nothing.
  await withPassword("get-totp-uri", { password }, session);
  const answer = await ask(path, { code }, session);
  if (isWrongCode(answer)) {
    const left = TRIES - countWrong(who);
    throw left > 0 ? wrongCode(answer, left) : new Refusal(PAUSED, 429);
  }
  if (answer.status !== 200) throw otherwise(answer);
  if (path === "verify-backup-code") countSpare(email, 1);
  wrongCodes().delete(who);
}

async function endOthers(session: string, email: string): Promise<void> {
  forgetTrusted();
  const { status } = await askAuth("/api/auth/revoke-other-sessions", {}, session).catch(() => { throw new Refusal(AWAY, 502); });
  if (status !== 200) throw new Refusal("Dokploy couldn't end the other sign-ins. Try again in a minute.", 502);
  endSessionsOf(email);
}

/** Everybody who is in with this account, except here. A window that has only a key needs the password and a code. */
export async function signOutOthers(from: SwitchyardSession, password: string, typed: string): Promise<void> {
  if (from.dokployCookie) {
    await endOthers(from.dokployCookie, from.email);
    return keepSession(from.dokployCookie, from.email);
  }
  const session = await signInAgain(from, password, typed);
  await endOthers(session, from.email).finally(() => signOutOfDokploy(session).catch(() => undefined));
}

export async function newSpareCodes(from: SwitchyardSession, password: string): Promise<string[]> {
  const session = from.dokployCookie || (await signInAgain(from, password));
  const { body } = await withPassword("generate-backup-codes", { password }, session);
  countSpare(from.email, null);
  return body.backupCodes as string[];
}
