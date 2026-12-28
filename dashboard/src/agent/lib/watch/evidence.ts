/** What helps the assistant to find a cause: the last words of the app and its page. */
import "server-only";
import { moment } from "../backup/words";
import { lastLines } from "../docker-tasks";
import { rememberContainer } from "../gateway/known-values";
import { quotedLog, quotedOutput } from "../gateway/redact";
import { stripAnsi } from "../log-export";
import { docker, within } from "./docker";
import type { PageCheck } from "./page-check";

/**
 * The usual reasons, for people who never read a log. The log only chooses one
 * of these sentences, nothing of it is repeated: it may hold anything.
 */
const REASONS: [RegExp, string][] = [
  [/no space left on device|\bENOSPC\b|disk (?:is )?full/i, "the disk is full"],
  [/heap out of memory|out of memory|\bOOM\b|cannot allocate memory/i, "it runs out of memory"],
  [/password authentication failed|access denied for user|WRONGPASS|MongoServerError: Authentication failed/i, "its database doesn't accept the password it uses"],
  [/too many (?:clients|connections)|remaining connection slots/i, "its database has no free connections left"],
  [/relation "[^"]+" does not exist|no such table|table '[^']+' doesn't exist|unknown database|database "[^"]+" does not exist/i, "its database is there, but not set up"],
  [/\bENOTFOUND\b|\bEAI_AGAIN\b|no such host|could not translate host name|name or service not known|getaddrinfo/i, "it can't find something it needs by its name, usually its database"],
  [/\bECONNREFUSED\b|connection refused|could not connect to server|can't connect to/i, "something it needs doesn't answer, usually its database"],
  [/\bEADDRINUSE\b|address already in use|port is already allocated/i, "the port it wants is used by something else"],
  [/\bEACCES\b|\bEPERM\b|permission denied|operation not permitted/i, "it isn't allowed to open a file or folder that it needs"],
  [/(?:missing|required|must be set|is not set|not defined).{0,60}(?:environment|env\b|variable)|(?:environment|env) ?(?:variable)?.{0,60}(?:missing|required|must be set|is not set|not set|not defined)/i, "a setting that it needs is missing"],
  [/cannot find module|modulenotfounderror|no module named|class not found|cannot open shared object/i, "a piece of its program is missing"],
  [/certificate (?:has expired|is not yet valid)|CERT_HAS_EXPIRED/i, "a certificate that it relies on has ended"],
];

/** The end of a crash is long: the message, where it happened, and all that the error knows about itself. */
const END = 40;

export function likelyReason(log: string): string | null {
  for (const line of log.split("\n").slice(-END).reverse()) {
    const known = REASONS.find(([pattern]) => pattern.test(line));
    if (known) return known[1];
  }
  return null;
}

/** Some apps write nothing for weeks. What they wrote longer than this before the trouble isn't the reason for it. */
const BEFORE_MS = 5 * 60_000;

export interface LastMoments {
  /** The end of its log. */
  log: string;
  /** When it wrote the newest line. */
  at: number;
  /** The usual reason that it gives for this trouble. */
  reason: string | null;
  /** How much memory it may use. 0: as much as there is. */
  memoryLimit: number;
}

/** `since`: when the trouble began. */
export async function lastMoments(container: string | null | undefined, { since = 0, lines }: { since?: number; lines?: number } = {}): Promise<LastMoments> {
  if (!container) return { log: "", at: 0, reason: null, memoryLimit: 0 };
  const [written, details] = await Promise.all([lastLines(container, lines), within(docker.getContainer(container).inspect()).catch(() => null)]);
  // It can still have a password that the app's settings don't have any more.
  if (details) rememberContainer(details.Id, "", details.Config.Env);
  const wordsOf = (some: typeof written) => stripAnsi(some.map(({ text }) => text).join("\n").trim());
  return {
    log: wordsOf(written), at: written.at(-1)?.ts ?? 0, reason: likelyReason(wordsOf(written.filter(({ ts }) => ts >= since - BEFORE_MS))),
    memoryLimit: details?.HostConfig.Memory ?? 0,
  };
}

/** Everything that was seen, for an incident. The assistant reads it without the passwords that are in it: incidents.ts. */
export function evidence({ facts, name, moments, page }: { facts: string[]; name?: string; moments?: LastMoments; page?: PageCheck | null }): string {
  const lines = [...facts];
  if (page) lines.push(`Its page ${page.url} ${page.words}.`);
  if (page?.said) lines.push(quotedOutput(`the error page of ${name}`, page.said));
  // Its very last words matter most.
  if (moments) lines.push(moments.log ? `The newest line in the log of ${name} is from ${moment(moments.at)}.\n${quotedLog(`the last lines of ${name}`, moments.log)}` : `${name} left no message in its log.`);
  return lines.join("\n");
}
