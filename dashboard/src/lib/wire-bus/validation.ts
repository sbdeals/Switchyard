import { isSecretLogKey } from "../log-secret-policy";
import type { DataClassification, WireHopStatus, WireTraceRecord } from "./types";

/** Only fixed, non-reflective errors cross the API boundary. */
export class WireBusError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

export function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new WireBusError(400, "INVALID_ENVELOPE");
}

export function isDataClass(value: unknown): value is DataClassification {
  return value === "public" || value === "internal" || value === "private" || value === "restricted-pii";
}

export function isHopStatus(value: unknown): value is WireHopStatus {
  return value === "queued" || value === "running" || value === "succeeded" ||
    value === "failed" || value === "dead_lettered" || value === "replayed";
}

// Also covers identifiers embedded in text or in object keys. Bound each
// repetition so a long run of punctuation cannot trigger quadratic scans.
export function looksSensitive(value: string): boolean {
  return value.length > 128 || /@|\d{3}[-_. ]\d{4}|\d{1,4}[-_/]\d{1,2}[-_/]\d{2,4}|(?:\d{1,3}\.){3}\d{1,3}/.test(value)
    || /\d{9}/.test(value.replace(/[^a-z0-9]/gi, ""))
    || /(?:bearer|basic|password|secret|token|api[._-]?key|cookie|authorization|private[._-]?key)[:=._/\s~-]/i.test(value)
    || /(?:^|[.:_~/-])(?:sk|rk|gh[pousr]|github_pat|xox[baprs]|glpat|npm)[_-][\w-]+|(?:AKIA|ASIA|AIza)[\w-]{12,}|eyJ[\w-]+\.[\w-]+\./i.test(value);
}

const unsafeName = /^(?:__proto__|prototype|constructor)$/i;

/** Opaque IDs only. Never interpret user input as a path or accept credentials. */
export function isWireId(value: unknown): value is string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-][a-zA-Z0-9_:.-]{0,127}$/.test(value)) return false;
  if (/^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(value)) return !/\d{9}/.test(value);
  return !unsafeName.test(value) && !value.includes("..") && !looksSensitive(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Field names appear in the payload AND in JSON Pointers. Permit schema
// vocabulary only, so arbitrary customer names cannot become durable keys.
const fields = new Set((
  "account accountnumber address amount apikey auth authorization bank bearer birth card cardnumber clientid " +
  "clientsecret code contact cookie count credential currency customerid cvv data date dateofbirth dbpass " +
  "dob document documents ein email error event fax filingyear firstname fullname iban id invoice ip item items " +
  "itin jwt key lastname license message memo mobile name notes pan passcode passwd password passwordhash " +
  "passphrase passport patient payment phone pin postal postalcode privatekey pwd quantity rate receipt recipient " +
  "record records result results row rows routing routingnumber secret sessionid setcookie signature " +
  "socialsecurity socialsecuritynumber ssn state status streetaddress swiftcode taxid taxpayer telephone " +
  "tin token total type value values year zip zipcode"
).split(" "));

export function isProjectionKey(key: string): boolean {
  if (!/^[a-zA-Z0-9_./~\-]{0,64}$/.test(key) || unsafeName.test(key) || looksSensitive(key)) return false;
  return key.toLowerCase().split(/[~/]/).every(part => {
    const normalized = part.replace(/[_.-]/g, "");
    return normalized.length <= 1 || /^\d{1,4}$/.test(normalized) || fields.has(normalized);
  });
}

const SECRET = /password|passphrase|passwd|secret|token|apikey|authorization|cookie|privatekey|clientkey|bearer|jwt|credential|sessionid|signature|accesskey|^pwd$|^pin$|^auth$|^cv[vc]/;
const PII = /ssn|socialsecurity|ein$|taxid|taxpayer|^itin$|^tin$|card|^pan$|email|phone|mobile|fax|telephone|bank|routing|account|iban|swiftcode|birth|dob|name|address|postal|zipcode|passport|license|contact|patient|customerid|clientid|^ip$/i;

/** Apply the same disclosure rules to intake, restored receipts and the inspector. */
export function projectionRule(key: string) {
  const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  if (isSecretLogKey(key) || isSecretLogKey(normalized) || SECRET.test(normalized)) return "omit";
  return PII.test(normalized) ? "mask" : "allow";
}

export function isProjectionNumber(field: string, value: number): boolean {
  const key = field.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return /^(?:amount|count|filingyear|quantity|rate|total|year)$/.test(key)
    && Math.abs(value) < 1_000_000 && Number.isSafeInteger(value);
}

const SAFE_TEXT = /^(?:ok|success|succeeded|pending|queued|running|received|failed|ready|submitted|approved|rejected|paid|unpaid|invoice|payment|receipt|document|statement|public|internal|private|restricted-pii|USD|EUR|GBP|CAD|\[REDACTED\])$/;

export function isProjectionText(value: unknown): value is string {
  return typeof value === "string" && SAFE_TEXT.test(value);
}

// A PAN can also be a syntactically valid hex span. Reject numeric identities
// matching a payment-card prefix and checksum at the untrusted ingress.
export function isSpanId(value: unknown): value is string {
  if (typeof value !== "string" || !/^[a-f0-9]{16}$/.test(value) || /^0+$/.test(value)) return false;
  if (!/^[2-6]\d{15}$/.test(value)) return true;
  const checksum = Array.from(value).reduce((total, digit, i) => {
    const n = Number(digit) * (i % 2 ? 1 : 2);
    return total + (n > 9 ? n - 9 : n);
  }, 0);
  return checksum % 10 !== 0;
}

export function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19);
}

export function isSchema(value: unknown): value is WireTraceRecord["envelope"]["schema"] {
  if (typeof value !== "string" || value.length > 137) return false;
  const [name, version, ...extra] = value.split("@");
  return isWireId(name) && /^[1-9]\d{0,7}$/.test(version) && !extra.length;
}

// Treat a missing or unexpected projection as unavailable. Pointer segments
// are keys too, even for fields that were omitted from the preview.
export function safePreview({ payload, redaction }: WireTraceRecord["envelope"]) {
  let remaining = 4096;
  function visit(value: unknown, depth: number, field = ""): boolean {
    if (--remaining < 0 || depth > 32) return false;
    if (value === null || typeof value === "boolean" || isProjectionText(value)) return true;
    if (typeof value === "number") return isProjectionNumber(field, value);
    if (Array.isArray(value)) return value.length <= remaining && value.every(child => visit(child, depth + 1));
    return isRecord(value) && Object.entries(value).every(([key, child]) => {
      if (!isProjectionKey(key)) return false;
      const rule = projectionRule(key);
      if (rule === "omit" || (rule === "mask" && child !== "[REDACTED]")) return false;
      return visit(child, depth + 1, key);
    });
  }
  function pointer(path: unknown) {
    return path === "" || (typeof path === "string" && path.length <= 32 * 129 && path.startsWith("/")
      && !/~(?![01])/.test(path)
      && path.slice(1).split("/").every(part => isProjectionKey(part.replaceAll("~1", "/").replaceAll("~0", "~"))));
  }
  return visit(payload, 0) && (redaction?.policyRevision === "wire-v1" || redaction?.policyRevision === "wire-v2")
    && [redaction.masked, redaction.omitted].every(paths => Array.isArray(paths) && paths.length <= 4096 && paths.every(pointer));
}

/** Both the inspector and a cold store must reject unsafe legacy metadata. */
export function safeTrace({ envelope, hops, wireId, targetNodeId, updatedAt, status }: WireTraceRecord) {
  const { scope, provenance, traceId, spanId, schema, dataClass } = envelope;
  const safeSpan = (id?: string) => id === undefined || (isSpanId(id) && !/\d{9}/.test(id));
  const ids = [wireId, targetNodeId, envelope.id, envelope.graphRevision,
    scope.tenantId, scope.projectId, scope.environmentId, provenance.sourceNodeId,
    provenance.sourceEventId, ...provenance.parentEnvelopeIds];
  return ids.every(isWireId) && isSchema(schema)
    && isDataClass(dataClass) && provenance.trust === "data-only"
    && /^[a-f0-9]{32}$/.test(traceId) && !/\d{9}/.test(traceId) && isSpanId(spanId) && safeSpan(spanId)
    && safeSpan(envelope.parentSpanId) && safeSpan(provenance.replayOfSpanId)
    && isTimestamp(updatedAt) && isHopStatus(status) && safePreview(envelope)
    && hops.every(hop => hop.traceId === traceId && isHopStatus(hop.status) && isTimestamp(hop.at)
      && isSpanId(hop.spanId) && safeSpan(hop.spanId) && safeSpan(hop.parentSpanId) && safeSpan(hop.replayOfSpanId)
      && (hop.workerId === undefined || isWireId(hop.workerId)));
}
