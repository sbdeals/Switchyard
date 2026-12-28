/** Switchyard's own name on this computer, and the ticket that takes a sign-in there (own-address.ts says why). */
import "server-only";
import { createHmac, randomBytes } from "node:crypto";
import { isOwnName, onThisComputer } from "./own-address";

const LETTERS = "abcdefghijklmnopqrstuvwxyz234567";

/** One for each account: somebody else who may sign in as well could tell an app the name. */
export function ownName(email: string): string {
  const secret = process.env.SWITCHYARD_SESSION_SECRET;
  if (!secret) throw new Error("SWITCHYARD_SESSION_SECRET is not set.");
  const bytes = createHmac("sha256", secret).update(`own name of ${email.trim().toLowerCase()}`).digest().subarray(0, 10);
  return `switchyard-${Array.from(bytes, (byte) => LETTERS[byte % 32]).join("")}.localhost`;
}

/** The address on this computer at which a browser has Switchyard open. */
export function addressHere(headers: Headers): URL | null {
  const host = headers.get("x-forwarded-host")?.split(",")[0].trim() || headers.get("host");
  if (!host || !URL.canParse(`http://${host}`)) return null;
  const page = new URL(`http://${host}`);
  return onThisComputer(page) || isOwnName(page.hostname) ? page : null;
}

/** Dokploy's cookies of somebody who has just signed in. */
export interface SignedIn { session: string; trusted?: string; email: string }

const TICKET_MS = 60_000;
const g = globalThis as unknown as { __switchyardTickets?: Map<string, { who: SignedIn; until: number }> };
const tickets = () => (g.__switchyardTickets ??= new Map());

export function giveTicket(who: SignedIn): string {
  for (const [ticket, { until }] of tickets()) if (until < Date.now()) tickets().delete(ticket);
  const ticket = randomBytes(32).toString("base64url");
  tickets().set(ticket, { who, until: Date.now() + TICKET_MS });
  return ticket;
}

/**
 * Each works once: at the name of whoever signed in, or where their sign-in page is. A link
 * from somebody else would sign the browser that opens it in as them.
 */
export function takeTicket(ticket: string | null, headers: Headers): SignedIn | null {
  const found = tickets().get(ticket ?? "");
  tickets().delete(ticket ?? "");
  if (!found || found.until < Date.now()) return null;
  const here = addressHere(headers);
  const isFromHere = ["same-origin", null].includes(headers.get("sec-fetch-site"));
  return here && (isFromHere || here.hostname === ownName(found.who.email)) ? found.who : null;
}
