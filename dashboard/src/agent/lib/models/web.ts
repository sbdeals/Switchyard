/**
 * Talks to the servers of brains. Not with fetch: that gives up after five
 * minutes without a word, and a computer without a graphics card can need longer.
 */
import "server-only";
import { lookup as lookUp, type LookupAddress } from "node:dns";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { hostAlias, isAllowedAddress } from "./address";

const LONGEST = 20_000_000;

type Lookup = (host: string, options: { all: true }, done: (error: Error | null, addresses: LookupAddress[]) => void) => void;

export interface Ask {
  method?: string;
  headers?: Record<string, string>;
  /** Sent as JSON. A string: exactly this. */
  body?: unknown;
  signal?: AbortSignal;
  /** Without it, only `signal` ends the waiting. */
  timeoutMs?: number;
  /** As long as nothing at all arrives. A line can go dead without a word, for example when a computer sleeps. */
  silentMs?: number;
  /** The owner typed this address in, so it is checked where it leads. */
  own?: boolean;
  lookup?: Lookup;
}

const refused = (address: string) => new Error(`${address} may not be asked`);

/** The start of the answer. Whatever it says and wherever it wants to send us: nothing is followed. */
export function open(address: string | URL, { method, headers = {}, body, signal, timeoutMs, silentMs, own, lookup = lookUp }: Ask = {}): Promise<IncomingMessage> {
  const url = new URL(address);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (own && (url.username || url.password || (isIP(host) && !isAllowedAddress(host)))) return Promise.reject(refused(host));
  const text = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  const signals = [signal, timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs)].filter((one) => one !== undefined);
  return new Promise((resolve, reject) => {
    const out = (url.protocol === "https:" ? https : http).request(url, {
      method: method ?? (text === undefined ? "GET" : "POST"), agent: false, signal: signals.length ? AbortSignal.any(signals) : undefined,
      headers: { ...(text === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(text) }), ...headers },
      ...(own || hostAlias(host) ? {
        // Checked where the connection is made: a name could lead elsewhere a moment later.
        lookup: (name: string, options: { all?: boolean }, done: (error: Error | null, address: string | LookupAddress[], family?: number) => void) =>
          lookup(name, { all: true }, (error, addresses) => {
            const allowed = error ? [] : addresses.filter((one) => isAllowedAddress(one.address, name));
            if (!allowed.length) return done(error ?? refused(name), []);
            if (options.all) done(null, allowed); else done(null, allowed[0].address, allowed[0].family);
          }),
      } : {}),
    }, resolve);
    if (silentMs) out.setTimeout(silentMs, () => out.destroy(new Error("Nothing came for too long.")));
    out.on("error", reject).end(text);
  });
}

export async function textOf(answer: IncomingMessage, most = LONGEST): Promise<string> {
  const pieces: Buffer[] = [];
  let size = 0;
  for await (const piece of answer as AsyncIterable<Buffer>) {
    pieces.push(piece);
    if ((size += piece.length) > most) throw new Error("The answer is too long.");
  }
  return Buffer.concat(pieces).toString("utf8");
}

export interface Answer<T> { status: number; /** Null: it wasn't JSON. */ json: T | null; text: string }

export async function ask<T = Record<string, unknown>>(address: string | URL, options: Ask = {}): Promise<Answer<T>> {
  const answer = await open(address, options);
  const text = await textOf(answer);
  let json: T | null = null;
  try { json = JSON.parse(text) as T; } catch { /* a page, not an answer */ }
  return { status: answer.statusCode ?? 502, json, text };
}

export async function* linesOf(answer: IncomingMessage): AsyncGenerator<string> {
  let rest = "";
  answer.setEncoding("utf8");
  for await (const piece of answer as AsyncIterable<string>) {
    const lines = (rest + piece).split("\n");
    rest = lines.pop()!;
    yield* lines;
  }
  if (rest) yield rest;
}
