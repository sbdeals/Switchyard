import * as crypto from "node:crypto";
import { setVariable, variableValues } from "./shared-variables.ts";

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

/** The v1 marker checksums UTF-8 text already stored alongside it. */
function digest(value: string): string {
  if (crypto.hash) return crypto.hash("sha256", value, "hex");
  // The CLI and MCP also compile this module for earlier Node 20 releases.
  const checksum = crypto.createHash("sha256");
  checksum.end(value, "utf8");
  return (checksum.read() as Buffer).toString("hex");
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
 * value is still there come back. Only read-only workspace observations can
 * tolerate a damaged comment. Never turn a cached credential into source.
 * The checksums detect such edits; they are not authentication. Callers must
 * still authorize the service and revalidate every reference's target scope.
 */
export function readReferenceEnvironment(stored: string, mode: "source" | "observe" = "source"): string {
  let text = stored.replace(MARKER_LINE, (line, _comment, start: number) =>
    /[^\r\n]$/.test(stored.slice(0, start)) && start + line.length < stored.length ? "\n" : "");
  for (const marker of markerLines(stored).reverse()) {
    try {
      if (!marker[1]!.startsWith(MARKER_PREFIX)) throw new Error();
      const { source, sha256, values } = decode(marker[1]!);
      if (typeof source !== "string" || markerLines(source).length || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error();
      const start = marker.index!;
      if (digest(stored.slice(0, start)) === sha256 && !stored.slice(start + marker[0].length).trim()) return source;
      // Older comments without per-variable checksums are usable only
      // while the complete runtime environment still matches.
      if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error();
      text = restoreLinks(text, variableValues(source), values);
    } catch {
      if (mode === "source") {
        throw new ReferenceVariableError("Cannot verify saved variable references. Restore the original variable source in Dokploy before continuing.");
      }
    }
  }
  return text;
}

/** Literal values are never taken from the original: they may be outdated. */
function restoreLinks(text: string, original: Record<string, string>, checksums: Record<string, string>): string {
  const current = variableValues(text);
  for (const [key, checksum] of Object.entries(checksums)) {
    if (!Object.hasOwn(original, key) || typeof checksum !== "string" || !/^[a-f0-9]{64}$/.test(checksum)) throw new Error();
    if (!Object.hasOwn(current, key) || digest(current[key]!) !== checksum) continue;
    // Restore even a broken reference. A removed dependency must fail
    // resolution instead of turning its old credential into a literal.
    if (original[key]?.includes("${{")) text = setVariable(text, key, original[key]);
  }
  return text;
}

/** The app name behind each linked name at the last save. Renaming a service keeps its app name. */
export function linkedAppNames(stored: string): Map<string, string> {
  try {
    const names: [string, unknown][] = Object.entries(decode(markerLines(stored).at(-1)![1]!).appNames);
    return new Map(names.filter((name): name is [string, string] => typeof name[1] === "string"));
  } catch {
    return new Map();
  }
}

/**
 * Persist runtime values for Dokploy's asynchronous worker while retaining the
 * raw editor source in a dotenv comment. Base64url is encoding, not encryption:
 * this entire env block must retain the existing secret access restrictions.
 */
export function storeReferenceEnvironment(
  source: string, resolved: string, appNames = new Map<string, string>(),
): string {
  if (markerLines(source).length > 0 || markerLines(resolved).length > 0) {
    throw new ReferenceVariableError("The switchyard:reference-source comment is reserved. Remove it from the variable source before saving.");
  }
  if (source === resolved) return source;
  const original = variableValues(source);
  const values = Object.fromEntries(Object.entries(variableValues(resolved))
    .filter(([key, value]) => value !== original[key]).map(([key, value]) => [key, digest(value)]));
  const content = { source, sha256: digest(resolved), values, appNames: Object.fromEntries(appNames) };
  const metadata = Buffer.from(JSON.stringify({ ...content, check: digest(JSON.stringify(content)) }), "utf8").toString("base64url");
  return `${resolved}\n${MARKER_PREFIX}${metadata}\n`;
}
