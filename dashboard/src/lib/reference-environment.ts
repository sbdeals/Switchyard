import { createHash } from "node:crypto";
import { setVariable, variableValues } from "./shared-variables";

const MARKER_PREFIX = "# switchyard:reference-source:v1:";
/** The comment with the line breaks that storing adds before and after it. */
const MARKER_LINE = /\n?^[ \t]*(# switchyard:reference-source[^\r\n]*)(?:\r\n|[\r\n])?/gm;

/** Only deliberate, value-free diagnostics may cross the server action boundary. */
export class ReferenceVariableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReferenceVariableError";
  }
}

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function markerLines(value: string): RegExpMatchArray[] {
  return [...value.matchAll(MARKER_LINE)];
}

/** Fails for a comment that was damaged. The first ones had no checksum of their own. */
function decode(marker: string) {
  const { check, ...content } = JSON.parse(Buffer.from(marker.slice(MARKER_PREFIX.length), "base64url").toString("utf8"));
  if (check !== undefined && check !== digest(JSON.stringify(content))) throw new Error("Damaged comment");
  return content;
}

/**
 * Recover the user's original source from the materialized Dokploy environment.
 * The command line, the MCP server or Dokploy's own page may have changed the
 * text since. Then the text counts as it is now, and only links whose filled-in
 * value is still there come back. A comment that cannot be used is ignored.
 * The checksums detect such edits; they are not authentication. Callers must
 * still authorize the service and revalidate every reference's target scope.
 */
export function readReferenceEnvironment(stored: string): string {
  let text = stored.replace(MARKER_LINE, (line, _comment, start: number) =>
    /[^\r\n]$/.test(stored.slice(0, start)) && start + line.length < stored.length ? "\n" : "");
  for (const marker of markerLines(stored).reverse()) {
    if (!marker[1].startsWith(MARKER_PREFIX)) continue;
    try {
      const { source, sha256, values } = decode(marker[1]);
      if (typeof source !== "string") continue;
      const start = marker.index!;
      if (digest(stored.slice(0, start)) === sha256 && !stored.slice(start + marker[0].length).trim()) return source;
      text = restoreLinks(text, variableValues(source), values ?? {});
    } catch { /* The current values stand. */ }
  }
  return text;
}

/** Literal values are never taken from the original: they may be outdated. */
function restoreLinks(text: string, original: Record<string, string>, checksums: Record<string, string>): string {
  const current = variableValues(text);
  for (const [key, checksum] of Object.entries(checksums)) {
    if (!Object.hasOwn(current, key) || digest(current[key]) !== checksum) continue;
    // A link that uses a variable removed elsewhere could not be filled in again.
    const complete = [...original[key].matchAll(/\$\{\{(.*?)\}\}/g)]
      .every(([, name]) => !Object.hasOwn(original, name) || Object.hasOwn(current, name));
    if (complete) text = setVariable(text, key, original[key]);
  }
  return text;
}

/** The app name behind each linked name at the last save. Renaming a service keeps its app name. */
export function linkedAppNames(stored: string): Map<string, string> {
  try {
    const names: [string, unknown][] = Object.entries(decode(markerLines(stored).at(-1)![1]).appNames);
    return new Map(names.filter((name): name is [string, string] => typeof name[1] === "string"));
  } catch {
    return new Map();
  }
}

/** What each link stood for at the last save, unless the variables that contain it have changed since. */
export function filledInLinks(stored: string): Map<string, string> {
  const filled = variableValues(stored);
  const found = new Map<string, string>();
  try {
    const { values, links } = decode(markerLines(stored).at(-1)![1]);
    for (const [link, key, start, length] of links) {
      if (Object.hasOwn(filled, key) && digest(filled[key]) === values[key]) found.set(link, filled[key].slice(start, start + length));
    }
  } catch { /* No comment, or none that can be used. */ }
  return found;
}

/**
 * Persist runtime values for Dokploy's asynchronous worker while retaining the
 * raw editor source in a dotenv comment. Base64url is encoding, not encryption:
 * this entire env block must retain the existing secret access restrictions.
 */
export function storeReferenceEnvironment(
  source: string, resolved: string, appNames = new Map<string, string>(), filledIn = new Map<string, string>(),
): string {
  if (markerLines(source).length > 0 || markerLines(resolved).length > 0) {
    throw new ReferenceVariableError("The switchyard:reference-source comment is reserved. Remove it from the variable source before saving.");
  }
  if (source === resolved) return source;
  const original = variableValues(source);
  const filled = variableValues(resolved);
  const values = Object.fromEntries(Object.entries(filled)
    .filter(([key, value]) => value !== original[key]).map(([key, value]) => [key, digest(value)]));
  // Where the value of each link is: in which variables, from which character, how long.
  const links = [...filledIn].flatMap(([link, value]) => Object.keys(values).filter((key) => filled[key].includes(value))
    .map((key) => [link, key, filled[key].indexOf(value), value.length]));
  const content = { source, sha256: digest(resolved), values, appNames: Object.fromEntries(appNames), links };
  const metadata = Buffer.from(JSON.stringify({ ...content, check: digest(JSON.stringify(content)) }), "utf8").toString("base64url");
  return `${resolved}\n${MARKER_PREFIX}${metadata}\n`;
}
