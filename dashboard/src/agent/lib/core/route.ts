/** Small helpers for routes that only the owner may use. */
import "server-only";
import type { Account } from "../dokploy";
import { redactErrorMessage } from "../error-redaction";
import { DISK_FULL, isDiskFull } from "./disk-full";
import { ownerOrRefusal, personOrRefusal } from "./owner";

const NO_STORE = { "Cache-Control": "no-store" };

/** Thrown for something the person can understand and change. Its text is shown as it is. */
export class Refusal extends Error {
  override name = "Refusal";
  constructor(message: string, readonly status = 400) { super(message); }
  /** By its name, because Next builds this file several times, and it can come from another copy. */
  static override [Symbol.hasInstance](value: unknown): boolean { return value instanceof Error && value.name === "Refusal"; }
}

/** For when nobody here knows more. The reason has to be in the log. */
export const SEE_LOG = "If it keeps happening, type npx switchyard-cli logs in a terminal on the computer that runs Switchyard, on Linux with sudo in front: that shows the reason.";

/** What the person gets to read. Everything else has to be in the log. */
export const wordsFor = (error: unknown): string =>
  error instanceof Refusal ? error.message : isDiskFull(error) ? DISK_FULL : `That didn't work. Try again. ${SEE_LOG}`;

export const answer = (body: unknown, status = 200): Response => Response.json(body, { status, headers: NO_STORE });

/**
 * Only for owners and admins. A Refusal becomes its sentence; anything else is
 * logged and becomes a general one, so that nothing internal gets out.
 */
export const forOwner = (request: Request, work: Work, when?: { lastKnown: boolean }): Promise<Response> => answerFor(request, ownerOrRefusal(request, when), work);

/** For everybody with an account here. What they may see is up to `work`. */
export const forPerson = (request: Request, work: Work): Promise<Response> => answerFor(request, personOrRefusal(request), work);

type Work = (person: Account) => Promise<Response> | Response;

async function answerFor(request: Request, who: Promise<Account | Response>, work: Work): Promise<Response> {
  const person = await who;
  if (person instanceof Response) return person;
  try {
    return await work(person);
  } catch (error) {
    if (error instanceof Refusal) return answer({ error: wordsFor(error) }, error.status);
    console.error(`[api] ${request.method} ${new URL(request.url).pathname}:`, redactErrorMessage(error, "failed"));
    return answer({ error: wordsFor(error) }, isDiskFull(error) ? 507 : 500);
  }
}

/** The JSON body as an object, or a Refusal. */
export async function bodyOf(request: Request, limit = 200_000): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > limit) throw new Refusal("That is too long.", 413);
  try {
    const body = JSON.parse(text || "{}") as unknown;
    if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch { /* below */ }
  throw new Refusal("Switchyard could not read that.");
}

/** A file that was sent as it is. The browser says how long it is: something on the way may have cut it off. */
export async function bytesOf(request: Request, most: number): Promise<Buffer> {
  const length = Number(request.headers.get("content-length") ?? NaN);
  if (length > most) throw new Refusal(`This file is too big. It can have ${Math.floor(most / 1024 / 1024)} MB at most.`, 413);
  const bytes = Buffer.from(await request.arrayBuffer());
  if (bytes.length !== length) throw new Refusal("This file didn't arrive completely. Try it again.");
  return bytes;
}

/** The name to write next to what somebody did. */
export const nameOfOwner = (owner: Account): string => owner.name || owner.email;
