import "server-only";
import { createHmac } from "node:crypto";
import { isSecretLogKey } from "../log-secret-policy";
import type { ContentId, DataClassification, Json, RedactionManifest } from "./types";
import { isDataClass, looksSensitive, requireValid, WireBusError } from "./validation";

export const KEY_VERSION = "k1";

/** JSON only, with UTF-16 ordinal key order and ECMAScript number encoding.
 * Reject lossy JSON coercions (e.g. Infinity to null) and unbounded trees. */
export function canonicalJson(value: unknown): string {
  let remaining = 4096;
  function encode(input: unknown, depth: number): string {
    requireValid(depth <= 32 && --remaining >= 0);
    if (input === null || typeof input === "boolean" || typeof input === "string"
        || (typeof input === "number" && Number.isFinite(input))) return JSON.stringify(input);
    requireValid(typeof input === "object");
    if (Array.isArray(input)) {
      requireValid(input.length <= remaining);
      return "[" + Array.from(input, (item) => encode(item, depth + 1)).join(",") + "]";
    }
    requireValid(Object.getPrototypeOf(input) === Object.prototype || Object.getPrototypeOf(input) === null);
    const entries = Object.entries(input).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return "{" + entries.map(([key, child]) => JSON.stringify(key) + ":" + encode(child, depth + 1)).join(",") + "}";
  }
  const json = encode(value, 0);
  if (Buffer.byteLength(json) > 128 * 1024) throw new WireBusError(413, "PAYLOAD_TOO_LARGE");
  return json;
}

export function serverSecret(): string {
  const secret = process.env.SWITCHYARD_WIRE_BUS_SECRET || process.env.SWITCHYARD_SESSION_SECRET;
  if (!secret) throw new WireBusError(503, "WIRE_BUS_UNAVAILABLE");
  return secret;
}

/** Purpose separation keeps payload equality and receipt identity independent. */
export function tenantDigest(tenantId: string, purpose: string, bytes: string, secret: string): string {
  requireValid(secret && tenantId);
  const key = createHmac("sha256", secret)
    .update(JSON.stringify(["switchyard/wire-bus", KEY_VERSION, tenantId, purpose])).digest();
  return createHmac("sha256", key).update(bytes).digest("hex");
}

export function contentId(tenantId: string, payload: unknown, secret = serverSecret()): ContentId {
  return `hmac-sha256:${tenantDigest(tenantId, "content", canonicalJson(payload), secret)}`;
}

const SECRET = /password|passphrase|passwd|secret|token|apikey|authorization|cookie|privatekey|clientkey|bearer|jwt|credential|sessionid|signature|accesskey|^pwd$|^pin$|^auth$|^cv[vc]/;
const PII = /ssn|socialsecurity|ein$|taxid|taxpayer|^itin$|^tin$|card|^pan$|email|phone|mobile|fax|telephone|bank|routing|account|iban|swiftcode|birth|dob|name|address|postal|zipcode|passport|license|contact|patient|customerid|clientid|^ip$/i;
const MASK = "[REDACTED]";
// Even an otherwise anonymous string may contain a name, address or an
// unlabelled credential. Keep only known status vocabulary in projections.
const SAFE_TEXT = /^(?:ok|success|succeeded|pending|queued|running|received|failed|ready|submitted|approved|rejected|paid|unpaid|invoice|payment|receipt|document|statement|public|internal|private|restricted-pii|USD|EUR|GBP|CAD)$/;

function pointerPart(key: string): string {
  return key.replaceAll("~", "~0").replaceAll("/", "~1");
}

/** Build a fresh projection. A sensitive *key* would leak in a pointer too,
 * so mask its entire container at the nearest safe path. */
export function redactPayload(
  payload: unknown,
  dataClass: DataClassification,
  options: { omitKeys?: readonly string[]; maskKeys?: readonly string[] } = {},
): { redactedPayload: Json; redaction: RedactionManifest } {
  requireValid(isDataClass(dataClass));
  const input: Json = JSON.parse(canonicalJson(payload));
  const omitted: string[] = [];
  const masked: string[] = [];
  function mask(path: string) {
    masked.push(path);
    return MASK;
  }
  function visit(value: Json, path: string): Json {
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "number") {
      return Math.abs(value) < 1_000_000 && Number.isSafeInteger(value) ? value : mask(path);
    }
    if (typeof value === "string") return SAFE_TEXT.test(value) ? value : mask(path);
    if (Array.isArray(value)) return value.map((item, i) => visit(item, path + "/" + i));
    const result: Record<string, Json> = Object.create(null);
    const keys = Object.keys(value);
    if (keys.some((key) => !/^[a-zA-Z0-9_./~\-]{0,64}$/.test(key) || looksSensitive(key)
      || /^(?:__proto__|prototype|constructor)$/.test(key))) return mask(path);
    for (const [key, child] of Object.entries(value)) {
      const childPath = path + "/" + pointerPart(key);
      const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
      if (isSecretLogKey(key) || SECRET.test(normalized) || options.omitKeys?.includes(key)) {
        omitted.push(childPath);
      } else if (PII.test(normalized) || options.maskKeys?.includes(key)) {
        result[key] = mask(childPath);
      } else {
        result[key] = visit(child, childPath);
      }
    }
    return result;
  }
  const redactedPayload = visit(input, "");
  return { redactedPayload, redaction: { policyRevision: "wire-v1", omitted, masked } };
}
