import { createHash } from "node:crypto";

const MARKER_PREFIX = "# switchyard:reference-source:v1:";
const MARKER_LINE = /^[ \t]*# switchyard:reference-source[^\r\n]*/gm;
const INVALID_METADATA = "Stored reference metadata is invalid. In Dokploy, remove the trailing switchyard:reference-source comment to adopt the current variables, then reopen Variables and restore any reference expressions.";
const EXTERNAL_CHANGE = "Environment variables changed outside Switchyard. In Dokploy, remove the trailing switchyard:reference-source comment to adopt those changes, then reopen Variables and restore any reference expressions.";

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

/**
 * Recover the user's original source from the materialized Dokploy environment.
 * The checksum detects external edits; it is not authentication. Callers must
 * still authorize the service and revalidate every reference's target scope.
 */
export function readReferenceEnvironment(stored: string): string {
  if (typeof stored !== "string") throw new ReferenceVariableError(INVALID_METADATA);
  const markers = markerLines(stored);
  if (markers.length === 0) return stored;
  if (markers.length !== 1) throw new ReferenceVariableError(INVALID_METADATA);

  const marker = markers[0];
  const start = marker.index!;
  const line = marker[0];
  const tail = stored.slice(start + line.length);
  // A generated manifest is a final comment, separated from the exact runtime
  // bytes by one additional LF. Do not guess after hand edits or truncation.
  if (!line.startsWith(MARKER_PREFIX) || start === 0 || stored[start - 1] !== "\n"
    || (tail !== "" && tail !== "\n")) {
    throw new ReferenceVariableError(INVALID_METADATA);
  }

  const encoded = line.slice(MARKER_PREFIX.length);
  let metadata: unknown;
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error();
    const bytes = Buffer.from(encoded, "base64url");
    const json = bytes.toString("utf8");
    if (bytes.toString("base64url") !== encoded || !Buffer.from(json, "utf8").equals(bytes)) {
      throw new Error();
    }
    metadata = JSON.parse(json);
  } catch {
    // JSON errors may quote source text or credentials. Never preserve a cause.
    throw new ReferenceVariableError(INVALID_METADATA);
  }
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)
    || !("source" in metadata) || typeof metadata.source !== "string"
    || !("sha256" in metadata) || typeof metadata.sha256 !== "string"
    || !/^[a-f0-9]{64}$/.test(metadata.sha256)
    || Object.keys(metadata).length !== 2 || markerLines(metadata.source).length > 0) {
    throw new ReferenceVariableError(INVALID_METADATA);
  }

  const materialized = stored.slice(0, start - 1);
  if (digest(materialized) !== metadata.sha256) {
    throw new ReferenceVariableError(EXTERNAL_CHANGE);
  }
  return metadata.source;
}

/**
 * Persist runtime values for Dokploy's asynchronous worker while retaining the
 * raw editor source in a dotenv comment. Base64url is encoding, not encryption:
 * this entire env block must retain the existing secret access restrictions.
 */
export function storeReferenceEnvironment(source: string, resolved: string): string {
  if (typeof source !== "string" || typeof resolved !== "string") {
    throw new ReferenceVariableError(INVALID_METADATA);
  }
  if (markerLines(source).length > 0 || markerLines(resolved).length > 0) {
    throw new ReferenceVariableError("The switchyard:reference-source comment is reserved. Remove it from the variable source before saving.");
  }
  if (source === resolved) return source;
  const metadata = Buffer.from(JSON.stringify({ source, sha256: digest(resolved) }), "utf8")
    .toString("base64url");
  return `${resolved}\n${MARKER_PREFIX}${metadata}\n`;
}
