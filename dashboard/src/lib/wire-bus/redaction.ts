import "server-only";
import { createHmac } from "node:crypto";
import { types } from "node:util";
import { isSecretLogKey } from "../log-secret-policy";
import type { ContentId, DataClassification, Json, RedactionManifest } from "./types";
import { isDataClass, isProjectionKey, isProjectionNumber, isProjectionText, isRecord, requireValid, WireBusError } from "./validation";

export const KEY_VERSION = "k1";

const MAX_BYTES = 128 * 1024;

function ownValue(input: object, key: string) {
  const property = Object.getOwnPropertyDescriptor(input, key);
  requireValid(property?.enumerable && Object.hasOwn(property, "value"));
  return property.value;
}

/** Charge each token once, before building larger strings. Never call a
 * producer's getter, toJSON method, or custom iterator during projection. */
export function canonicalJson(value: unknown): string {
  let remaining = 4096;
  let bytes = MAX_BYTES;
  const ancestors = new Set<object>();
  const tooLarge = () => new WireBusError(413, "PAYLOAD_TOO_LARGE");

  function token(input: string | number | boolean | null) {
    if (typeof input === "string" && input.length > bytes) throw tooLarge();
    const encoded = JSON.stringify(input);
    bytes -= Buffer.byteLength(encoded);
    if (bytes < 0) throw tooLarge();
    return encoded;
  }

  function encode(input: unknown, depth: number): string {
    requireValid(depth <= 32 && --remaining >= 0);
    if (input === null || typeof input === "boolean" || typeof input === "string"
        || (typeof input === "number" && Number.isFinite(input))) return token(input);
    requireValid(typeof input === "object" && !types.isProxy(input) && !ancestors.has(input));
    ancestors.add(input);
    const array = Array.isArray(input);
    requireValid(array ? Object.getPrototypeOf(input) === Array.prototype && input.length <= remaining : isRecord(input));
    const keys = Reflect.ownKeys(input);
    if (array) {
      // Dense arrays have one own key per index plus length.
      requireValid(keys.length === input.length + 1);
      keys.pop();
    }
    requireValid(keys.length <= remaining);
    bytes -= 2 + Math.max(0, keys.length - 1) + (array ? 0 : keys.length);
    if (bytes < 0) throw tooLarge();
    const pairs = keys.map((key, index) => {
      requireValid(typeof key === "string" && (!array || key === String(index)));
      return { key, prefix: array ? "" : token(key) + ":" };
    });
    if (!array) pairs.sort(({ key: a }, { key: b }) => a < b ? -1 : a > b ? 1 : 0);
    const body = pairs.map(({ key, prefix }) => prefix + encode(ownValue(input, key), depth + 1)).join(",");
    ancestors.delete(input);
    return array ? "[" + body + "]" : "{" + body + "}";
  }
  return encode(value, 0);
}

export function serverSecret(): string {
  const secret = process.env.SWITCHYARD_WIRE_BUS_SECRET || process.env.SWITCHYARD_SESSION_SECRET;
  if (!secret?.trim()) throw new WireBusError(503, "WIRE_BUS_UNAVAILABLE");
  return secret;
}

/** Purpose separation keeps payload equality and receipt identity independent. */
export function tenantDigest(tenantId: string, purpose: string, bytes: string, secret: string): string {
  requireValid(typeof secret === "string" && secret.trim() && typeof tenantId === "string" && tenantId);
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
  return projectJson(canonicalJson(payload), options);
}

/** Fingerprint and redact the same immutable bytes, even for direct producers. */
export function projectPayload(tenantId: string, payload: unknown, secret: string) {
  const json = canonicalJson(payload);
  const contentId: ContentId = `hmac-sha256:${tenantDigest(tenantId, "content", json, secret)}`;
  return { contentId, ...projectJson(json, {}) };
}

function projectJson(json: string, options: { omitKeys?: readonly string[]; maskKeys?: readonly string[] }) {
  const input: Json = JSON.parse(json);
  const omitted: string[] = [];
  const masked: string[] = [];
  let pointerBytes = 0;
  function record(paths: string[], path: string) {
    pointerBytes += Buffer.byteLength(path);
    if (pointerBytes > MAX_BYTES) throw new WireBusError(413, "TRACE_TOO_LARGE");
    paths.push(path);
  }
  function mask(path: string) {
    record(masked, path);
    return MASK;
  }
  function visit(value: Json, path: string, field = ""): Json {
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "number") {
      return isProjectionNumber(field, value) ? value : mask(path);
    }
    if (typeof value === "string") return isProjectionText(value) ? value : mask(path);
    if (Array.isArray(value)) return value.map((item, i) => visit(item, path + "/" + i));
    const result: Record<string, Json> = Object.create(null);
    const keys = Object.keys(value);
    if (keys.some(key => !isProjectionKey(key))) return mask(path);
    for (const [key, child] of Object.entries(value)) {
      const childPath = path + "/" + pointerPart(key);
      const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
      if (isSecretLogKey(key) || SECRET.test(normalized) || options.omitKeys?.includes(key)) {
        record(omitted, childPath);
      } else if (PII.test(normalized) || options.maskKeys?.includes(key)) {
        result[key] = mask(childPath);
      } else {
        result[key] = visit(child, childPath, key);
      }
    }
    return result;
  }
  const redactedPayload = visit(input, "");
  return { redactedPayload, redaction: { policyRevision: "wire-v2", omitted, masked } };
}
