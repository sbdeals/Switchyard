/**
 * Does an app's page open? Asked the way a visitor asks: through the router and
 * with the app's own address, but from inside, so that it also works where the
 * address only exists on somebody's own computer (shop.localhost).
 */
import "server-only";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { TLSSocket } from "node:tls";
import { appUrl } from "../app-url";
import { beginningOf } from "../cut";
import type { AppDomain } from "../dokploy";
import { htmlText } from "../html-text";
import { certificateError, observeCertificate } from "../tls-diagnostics";
import { runningRouter, within } from "./docker";
import { rememberVisit } from "./own-visits";

export type PageState =
  /** A person sees a page. */
  | "opens"
  /** The app answers, but not with a page: an API, or nothing at this path. */
  | "answers"
  /** The app answers with an error of its own. */
  | "broken"
  /** The router knows the address, but nothing answers behind it. */
  | "silent"
  /** The router doesn't know the address (yet). */
  | "unknown"
  /** It opens, but only after a warning of the browser. */
  | "certificate"
  /** The router itself doesn't answer. */
  | "no-router";

export interface PageCheck {
  state: PageState;
  ok: boolean;
  /** No router was requested on Desktop and none is running. Retrying won't change that. */
  routingDisabled?: true;
  url: string;
  status: number | null;
  title: string | null;
  ms: number;
  /** For a person, as the end of "Its page ...": "opens", "doesn't answer (502)". */
  words: string;
  /** What an error page says, for whoever looks for the cause. */
  said: string | null;
  /** The last moment of the certificate of an https address. null: it has none that browsers trust. */
  certificateEnds: number | null;
}

type Address = Pick<AppDomain, "https" | "host"> & Partial<Pick<AppDomain, "path">>;
interface Answer {
  status: number;
  type: string;
  /** The names of its headers, as they came. */
  headers: string[];
  body: string;
  to: string | undefined;
  cookies: string[];
  ends: number | null;
}
/** The answer at the end of the way, and how the way ended if not with a page. */
interface Visit { answer: Answer; circle?: boolean; onTo?: string }

/** Where the router is: in Switchyard's own network, or beside a dashboard that runs from source. */
const ROUTERS = ["dokploy-traefik", "switchyard-traefik", "127.0.0.1"];
const g = globalThis as unknown as { __switchyardRouter?: { host: string; at: number } };
const KEEP_BYTES = 64 * 1024;
/** A page is read to its end like in a browser, but a film isn't. */
const READ_BYTES = 1024 * 1024;
const TIMEOUT_MS = 10_000;
const MOST_REDIRECTS = 5;
const ENDED = "CERT_HAS_EXPIRED";
const NO_CONNECTION = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH"]);

class CertificateWarning extends Error {
  constructor(readonly expired: boolean, readonly ends: number | null) {
    super(expired ? "its certificate has ended" : "its address has no valid certificate yet");
  }
}

function ask(router: string, { https, host, path }: Address, cookies: string, signal: AbortSignal): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    let certificateEnds: number | null = null;
    let enough: (() => void) | undefined;
    const read = (response: IncomingMessage) => {
      const socket = response.socket as TLSSocket;
      const parts: Buffer[] = [];
      let size = 0;
      const ends = https ? Date.parse(socket.getPeerCertificate()?.valid_to) : NaN;
      const done = () => {
        const status = response.statusCode ?? 0;
        rememberVisit({ host, status, bytes: size, ms: Date.now() - startedAt });
        resolve({
          status, type: response.headers["content-type"] ?? "", headers: response.rawHeaders.filter((_, place) => place % 2 === 0).map((name) => name.toLowerCase()),
          body: Buffer.concat(parts).toString("utf8"),
          to: response.headers.location, cookies: response.headers["set-cookie"] ?? [],
          ends: Number.isNaN(ends) ? null : ends,
        });
      };
      response.on("data", (part: Buffer) => {
        if (size < KEEP_BYTES) parts.push(part);
        size += part.length;
        // A visitor already sees something while the rest is still coming.
        enough = done;
        if (size >= READ_BYTES) { done(); response.destroy(); }
      });
      response.on("end", done);
      response.on("error", reject);
    };
    const options = {
      hostname: router, method: "GET", path: path?.startsWith("/") ? path : "/", agent: false as const, signal,
      headers: {
        Host: new URL(appUrl({ https, host })).host, Accept: "text/html,*/*;q=0.8", "User-Agent": "Switchyard page check",
        ...(cookies && { Cookie: cookies }),
      },
    };
    const request = https
      ? httpsRequest({ ...options, port: 443, servername: host, rejectUnauthorized: true }, read)
      : httpRequest({ ...options, port: 80 }, read);
    if (https) request.once("socket", (socket) => observeCertificate(socket as TLSSocket, (peer) => {
      const end = Date.parse(peer.valid_to);
      if (Number.isFinite(end)) certificateEnds = end;
    }));
    request.on("error", (error) => {
      if (signal.aborted && enough) return enough();
      if (https && certificateError(error)) {
        const expired = cause(error) === ENDED;
        return reject(new CertificateWarning(expired, expired ? certificateEnds : null));
      }
      // The router writes down that the visitor went away.
      if (signal.aborted) rememberVisit({ host, status: 499, bytes: 0, ms: Date.now() - startedAt });
      reject(error);
    });
    request.end();
  });
}

const cause = (error: unknown): string => {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  return code || (error instanceof Error ? error.name : "");
};

/** Tries the last known router first, then the others. */
async function askRouter(address: Address, cookies: string, signal: AbortSignal, selected?: string): Promise<Answer> {
  const known = g.__switchyardRouter;
  const order = selected ? [selected] : known ? [known.host, ...ROUTERS.filter((host) => host !== known.host)] : ROUTERS;
  let failure: unknown;
  for (const router of order) {
    try {
      const answer = await ask(router, address, cookies, signal);
      g.__switchyardRouter = { host: router, at: Date.now() };
      return answer;
    } catch (error) {
      failure ??= error;
      if (!NO_CONNECTION.has(cause(error))) throw error;
    }
  }
  throw failure;
}

/** Goes where a visitor's browser would go, as long as it stays with this app. */
async function visit(address: Address, signal: AbortSignal, router?: string): Promise<Visit> {
  // Some apps send everybody round until they have a cookie.
  const cookies = new Map<string, string>();
  for (let turn = 0; ; turn++) {
    const answer = await askRouter(address, [...cookies.values()].join("; "), signal, router);
    if (answer.status < 300 || answer.status >= 400 || !answer.to || !URL.canParse(answer.to, appUrl(address))) return { answer };
    const next = new URL(answer.to, appUrl(address));
    const https = next.protocol === "https:";
    if (next.host !== new URL(appUrl({ https, host: address.host })).host) return { answer, onTo: next.host };
    if (turn === MOST_REDIRECTS) return { answer, circle: true };
    for (const cookie of answer.cookies) cookies.set(cookie.split("=")[0], cookie.split(";")[0]);
    address = { https, host: address.host, path: next.pathname + next.search };
  }
}

const cut = (text: string, length: number): string => (text.length > length ? `${beginningOf(text, length)}…` : text);

function titleOf({ type, body }: Answer): string | null {
  if (!/html/i.test(type)) return null;
  const title = /<title[^>]*>([^<]+)/i.exec(body)?.[1].replace(/\s+/g, " ").trim();
  return title ? cut(title, 200) : null;
}

/** What a person would read there. */
const textOf = ({ body }: Answer): string | null => cut(htmlText(body), 600) || null;

/** Traefik's own words, for an address it doesn't know or an app that doesn't answer. An app says it differently. */
const routerSays = ({ type, body }: Answer, words: RegExp) => /^(text\/plain|$)/.test(type) && words.test(body.trim());

/**
 * Programs written in Go say "404 page not found" as well, because so is the
 * router. But what it only passes on has its headers in alphabetical order,
 * and in an answer of its own the date comes after the others.
 */
const isRoutersOwn = ({ headers }: Answer) => headers.includes("x-content-type-options") && headers.indexOf("date") > headers.indexOf("x-content-type-options");

/** What the usual numbers of an app's own error mean. */
const MEANS: Record<number, string> = {
  500: "a problem inside the app", 502: "a part of it doesn't answer", 503: "not ready, or too busy", 504: "a part of it takes too long",
};

function judge({ answer, circle, onTo }: Visit): Pick<PageCheck, "state" | "words"> {
  const { status } = answer;
  const empty = !answer.body.trim();
  if (status === 404 && routerSays(answer, /^404 page not found$/) && isRoutersOwn(answer)) return { state: "unknown", words: "isn't reachable under this address" };
  if (status >= 502 && status <= 504 && routerSays(answer, /^(Bad Gateway|Service Unavailable|Gateway Timeout|no available server)$/i)) {
    return { state: "silent", words: `doesn't answer (${status})` };
  }
  if (status >= 500) return { state: "broken", words: `answers with an error (${status}${MEANS[status] ? `: ${MEANS[status]}` : ""})` };
  if (circle) return { state: "broken", words: "sends its visitors around in circles" };
  if (onTo) return { state: "opens", words: `opens and sends visitors on to ${onTo}` };
  if (status === 401) return { state: "opens", words: "opens and asks for a sign-in" };
  if (status === 403) return { state: "answers", words: "answers, but doesn't let visitors in (403)" };
  if (status === 404) return { state: "answers", words: "answers, but there is nothing at its start address (404)" };
  if (status >= 300) return { state: "answers", words: `answers, but not with a page (${status})` };
  // Somebody who opens an empty page sees a white window. An API has nothing to show and doesn't promise a page.
  if (empty && /html/i.test(answer.type)) return { state: "broken", words: "opens, but it is empty" };
  if (empty) return { state: "answers", words: "answers, but there is nothing to see at its start address" };
  return { state: "opens", words: "opens" };
}

export async function checkPage(address: Address, { signal, timeoutMs = TIMEOUT_MS, router }: { signal?: AbortSignal; timeoutMs?: number; router?: string } = {}): Promise<PageCheck> {
  const startedAt = Date.now();
  const url = appUrl(address);
  const limit = AbortSignal.timeout(timeoutMs);
  const result = (state: PageState, words: string, answer?: Answer): PageCheck => ({
    state, words, url, ok: state === "opens" || state === "answers", status: answer?.status ?? null,
    title: answer && state === "opens" ? titleOf(answer) : null, ms: Date.now() - startedAt,
    said: answer && answer.status >= 400 ? textOf(answer) : null, certificateEnds: answer?.ends ?? null,
  });
  const checking = signal ? AbortSignal.any([signal, limit]) : limit;
  signal?.throwIfAborted();
  if (!router && process.env.SWITCHYARD_LOCAL_INGRESS === "off") {
    try {
      router = await within(runningRouter(checking), timeoutMs);
    } catch {
      signal?.throwIfAborted();
      return result("no-router", "couldn't be checked because Switchyard couldn't look up the local router");
    }
    signal?.throwIfAborted();
    if (!router) {
      return { ...result("no-router", "wasn't checked because local routing is disabled on this computer"), routingDisabled: true };
    }
  }
  try {
    const seen = await visit(address, checking, router);
    const { state, words } = judge(seen);
    return result(state, words, seen.answer);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof CertificateWarning) {
      return { ...result("certificate", `opens only after a security warning, because ${error.message}`), certificateEnds: error.ends };
    }
    const seconds = Math.round(timeoutMs / 1000);
    if (limit.aborted) return result("silent", `doesn't answer within ${seconds} second${seconds === 1 ? "" : "s"}`);
    if (NO_CONNECTION.has(cause(error))) return result("no-router", "couldn't be checked because Switchyard couldn't reach the router");
    return result("silent", "breaks off without an answer");
  }
}

const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

/** Asks again until it opens or the time is up. An app may need a moment after its start. */
export async function waitForPage(address: Address, { signal, forMs }: { signal?: AbortSignal; forMs: number }): Promise<PageCheck> {
  const until = Date.now() + forMs;
  for (;;) {
    const check = await checkPage(address, { signal, timeoutMs: Math.max(1_000, Math.min(TIMEOUT_MS, until - Date.now())) });
    if (check.ok || check.routingDisabled || Date.now() >= until) return check;
    await pause(1_000, signal);
    signal?.throwIfAborted();
  }
}
