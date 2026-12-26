export const LOG_LEVELS = ["error", "warn", "info", "debug"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number] | "unknown";

export const MAX_LOG_LINES = 2000;
export const MAX_LOG_LINE_LENGTH = 8192;

export interface LogSource {
  id: string;
  name: string;
  appName: string;
}

export interface LogBatch {
  source: LogSource;
  lines: string[];
}

export interface LogEntry {
  id: string;
  sourceId: string;
  serviceName: string;
  ts: number | null;
  /** Docker timestamp precision beyond the whole milliseconds in ts. */
  subMillisecondNanos?: number;
  text: string;
  level: LogLevel;
  json?: unknown;
  truncated: boolean;
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, "g");
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.(\d+))?(?:Z|[+-]\d{2}:\d{2}))\s+/;
const DATE_PREFIX = /^\[?(?:\d{4}-\d{2}-\d{2}[T ])?\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:\d{2})?\]?\s*/;

function levelFrom(value: unknown): LogLevel {
  if (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value))) {
    switch (Number(value)) {
      case 10:
      case 20: return "debug";
      case 30: return "info";
      case 40: return "warn";
      case 50:
      case 60: return "error";
      default: return "unknown";
    }
  }
  if (typeof value !== "string") return "unknown";
  switch (value.toLowerCase().trim()) {
    case "fatal":
    case "panic":
    case "critical":
    case "err":
    case "error": return "error";
    case "warning":
    case "warn": return "warn";
    case "notice":
    case "info": return "info";
    case "trace":
    case "debug": return "debug";
    default: return "unknown";
  }
}

function timestampFrom(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    // Most JSON loggers use epoch milliseconds; some use epoch seconds.
    const ts = Math.abs(value) < 100_000_000_000 ? value * 1000 : value;
    return Number.isFinite(new Date(ts).getTime()) ? ts : null;
  }
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}[T ]/.test(value)) return null;
  const ts = Date.parse(value);
  return Number.isFinite(ts) ? ts : null;
}

function hash(text: string): string {
  let value = 2166136261;
  for (let i = 0; i < text.length; i++) {
    value = Math.imul(value ^ text.charCodeAt(i), 16777619);
  }
  return (value >>> 0).toString(36);
}

export function parseLogLine(line: string, source: LogSource, index = 0): LogEntry {
  // Bound work and JSON allocations even when a container emits one huge line.
  const raw = line.slice(0, MAX_LOG_LINE_LENGTH + 64);
  let text = raw.replace(ANSI, "").replace(/\r$/, "");
  const timestamp = text.match(TIMESTAMP);
  let ts = timestamp ? timestampFrom(timestamp[1]) : null;
  const subMillisecondNanos = ts === null ? 0 : Number((timestamp?.[2] ?? "").padEnd(9, "0").slice(3, 9));
  if (timestamp && ts !== null) text = text.slice(timestamp[0].length);
  const truncated = line.length > raw.length || text.length > MAX_LOG_LINE_LENGTH;
  text = text.slice(0, MAX_LOG_LINE_LENGTH);

  let json: unknown;
  let level: LogLevel = "unknown";
  if (!truncated && /^[\s]*[\[{]/.test(text)) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed !== null && typeof parsed === "object") {
        json = parsed;
        if (!Array.isArray(parsed)) {
          const record = parsed as Record<string, unknown>;
          level = levelFrom(record.level);
          ts ??= timestampFrom(record.timestamp) ?? timestampFrom(record.time) ?? timestampFrom(record.ts);
        }
      }
    } catch {
      // Partial or malformed JSON is still useful as a plain log line.
    }
  }
  if (level === "unknown") {
    const prefix = text.trimStart().replace(DATE_PREFIX, "").match(/^[\[(]?(fatal|panic|critical|error|err|warning|warn|notice|info|trace|debug)(?=$|[\s\]):\-])/i);
    if (prefix) level = levelFrom(prefix[1]);
  }

  return {
    id: `${source.id}:${hash(`${timestamp?.[1] ?? ts ?? ""}\n${text}`)}:${index}`,
    sourceId: source.id,
    serviceName: source.name,
    ts,
    ...(subMillisecondNanos === 0 ? {} : { subMillisecondNanos }),
    text,
    level,
    ...(json === undefined ? {} : { json }),
    truncated,
  };
}

/** Merge a bounded recent snapshot. Undated lines sort first and remain visible. */
export function mergeLogs(batches: LogBatch[], options: { since: number; limit?: number }): LogEntry[] {
  const requested = options.limit ?? MAX_LOG_LINES;
  const limit = Number.isFinite(requested) ? Math.max(0, Math.min(MAX_LOG_LINES, Math.floor(requested))) : MAX_LOG_LINES;
  if (limit === 0) return [];
  const entries: LogEntry[] = [];
  for (const batch of batches) {
    for (const line of batch.lines) {
      const entry = parseLogLine(line, batch.source);
      if (entry.ts !== null && entry.ts < options.since) continue;
      // Insert after equal timestamps to preserve source order, retaining only
      // the newest entries throughout processing rather than collecting all logs.
      const time = entry.ts ?? -Infinity;
      let low = 0;
      let high = entries.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        const other = entries[middle];
        const otherTime = other.ts ?? -Infinity;
        if (otherTime < time || (otherTime === time && (other.subMillisecondNanos ?? 0) <= (entry.subMillisecondNanos ?? 0))) low = middle + 1;
        else high = middle;
      }
      if (entries.length === limit && low === 0) continue;
      entries.splice(low, 0, entry);
      if (entries.length > limit) entries.shift();
    }
  }

  // Identical lines are separate events. Occurrence counts are bounded by the
  // retained snapshot and ordinary IDs survive a changing Docker tail window.
  const occurrences = new Map<string, number>();
  return entries.map((entry) => {
    const occurrence = occurrences.get(entry.id) ?? 0;
    occurrences.set(entry.id, occurrence + 1);
    return { ...entry, id: `${entry.id}:${occurrence}` };
  });
}

export const MAX_LOG_QUERY_LENGTH = 512;

export type SearchableLog = Pick<LogEntry, "sourceId" | "serviceName" | "text" | "level" | "json">;
type LogPredicate = (entry: SearchableLog) => boolean;
export interface LogQuery {
  error: string | null;
  matches: LogPredicate;
}

function httpStatus(entry: SearchableLog): number | undefined {
  const record = (value: unknown) => value && typeof value === "object"
    ? value as Record<string, unknown> : undefined;
  const data = record(entry.json);
  // Trust explicit fields over arbitrary message text, durations or request IDs.
  if (data) {
    const response = record(data.res ?? data.response);
    const status = data.status ?? data.statusCode ?? data.status_code ?? data.DownstreamStatus
      ?? response?.statusCode ?? response?.status ?? record(data.http)?.status_code;
    if ((typeof status === "number" || typeof status === "string") && /^[1-5]\d\d$/.test(String(status))) return Number(status);
    return;
  }
  const match = /\b(?:status(?:_?code)?\s*[:=]\s*"?|HTTP\/\d(?:\.\d)?"?\s+)([1-5]\d\d)\b/i.exec(entry.text);
  return match ? Number(match[1]) : undefined;
}

function statusPredicate(value: string): LogPredicate {
  const family = /^([1-5])xx$/i.exec(value);
  if (family) return (entry) => Math.floor((httpStatus(entry) ?? 0) / 100) === Number(family[1]);
  const match = /^(>=|<=|>|<|=)?([1-5]\d\d)$/.exec(value);
  if (!match) throw new Error("Use a status like 404, 5xx or >=500.");
  const code = Number(match[2]);
  return (entry) => {
    const status = httpStatus(entry);
    if (status === undefined) return false;
    switch (match[1]) {
      case ">=": return status >= code;
      case "<=": return status <= code;
      case ">": return status > code;
      case "<": return status < code;
      default: return status === code;
    }
  };
}

/**
 * Even a single /.*missing/ can backtrack quadratically on long lines.
 * Find maximal runs after a matching prefix and advance a suffix cursor only
 * forwards. No later start inside the same run can reach a further suffix.
 */
function matchRuns(prefix: string, atom: string, suffix: string, flags: string): LogPredicate {
  const runs = new RegExp(`(?<=${prefix})(?:${atom})*`, flags + "gu");
  const ends = new RegExp(suffix, flags + "gu");
  return ({ text }) => {
    let nextEnd = -1;
    for (const run of text.matchAll(runs)) {
      if (nextEnd < run.index) {
        ends.lastIndex = run.index;
        const end = ends.exec(text);
        if (!end) return false;
        nextEnd = end.index;
      }
      if (nextEnd <= run.index + run[0].length) return true;
    }
    return false;
  };
}

/** Accept a bounded subset of JS regexes for main-thread filtering. */
function logRegex(source: string, flags: string): LogPredicate {
  const complex = new Error("Simplify the regex. Avoid repeated groups, multiple wildcards and backreferences.");
  if (source.length > 128) throw complex;
  let choices = 1;
  let depth = 0;
  let alternative = false;
  let atom = "";
  let split: { prefix: string; atom: string; suffix: string } | undefined;
  // Keep escapes, character classes, noncapturing groups and counts intact.
  const tokens = /\\.|\[(?:\\.|[^\]\\])*\]|\(\?:|\{\d+(?:,\d*)?\}|[\s\S]/gu;
  for (const token of source.matchAll(tokens)) {
    const [part] = token;
    if (/^\\[\dkcxupP]/.test(part)) throw complex;
    if (part === "(" || part === "(?:") depth++;
    if (part === ")") depth--;
    if (part === "|") {
      if (depth === 0) alternative = true;
      choices *= 2;
    }
    const count = /^\{(\d+)(?:,(\d*))?\}$/.exec(part);
    if (count || part === "?" || part === "*" || part === "+") {
      if (!atom || atom === ")" || atom === "(") throw complex;
      const min = count ? Number(count[1]) : Number(part === "+");
      const max = count ? count[2] ?? count[1] : part === "?" ? "1" : "";
      if (min > 128 || Number(max) > 128) throw complex;
      if (!max) {
        if (split || depth !== 0) throw complex;
        const prefix = source.slice(0, token.index - atom.length) + (min ? `${atom}{${min}}` : "");
        const suffix = source.slice(token.index + part.length).replace(/^\?/, "");
        split = { prefix, atom, suffix };
      } else choices *= Math.max(1, Number(max) - min + 1);
    }
    if (choices > 64 || (split && alternative)) throw complex;
    atom = part;
  }
  try {
    const regex = new RegExp(source, flags + "u");
    if (split) return matchRuns(split.prefix, split.atom, split.suffix, flags);
    return (entry) => regex.test(entry.text);
  } catch {
    throw new Error("Invalid regex. Check brackets and escapes.");
  }
}

function logTerm(field: string, token: string): LogPredicate {
  const regex = /^\/((?:\\.|[^/\\])+)\/(i?)$/i.exec(token);
  if (!field && regex) return logRegex(regex[1], regex[2].toLowerCase());
  let value = token;
  if (value.startsWith('"')) {
    if (value.length < 2 || !value.endsWith('"')) throw new Error("Close the quoted phrase.");
    value = value.slice(1, -1).replace(/\\(["\\])/g, "$1");
  }
  const lower = value.toLowerCase();
  if (field === "@service:") {
    if (!lower) throw new Error("Enter a service name.");
    return (entry) => entry.serviceName.toLowerCase() === lower || entry.sourceId.toLowerCase() === lower;
  }
  if (field === "@level:") {
    const levels = lower.split("|").map((part) => {
      const level = levelFrom(part);
      if (level === "unknown" && part !== "unknown") throw new Error("Use error, warn, info, debug or unknown.");
      return level;
    });
    return (entry) => levels.includes(entry.level);
  }
  if (field === "status:" || field === "@status:") return statusPredicate(value);
  return (entry) => entry.text.toLowerCase().includes(lower);
}

/** Compile once per edit. A malformed filter never silently matches every line. */
export function parseLogQuery(input: string): LogQuery {
  if (input.length > MAX_LOG_QUERY_LENGTH) return { error: `Use up to ${MAX_LOG_QUERY_LENGTH} characters.`, matches: () => false };
  const terms: LogPredicate[] = [];
  const scanner = /\s*(-?)(@level:|@service:|@?status:)?("(?:\\.|[^"\\])*"|\/(?:\\.|[^/\\])+\/i?|\S*)(?=\s|$)/iy;
  const text = input.trim();
  try {
    while (scanner.lastIndex < text.length) {
      const match = scanner.exec(text);
      if (!match?.[0]) throw new Error("Check the query syntax.");
      const [, exclude, field, token] = match;
      if (!field && !token) throw new Error("Add a term after the minus sign.");
      const predicate = logTerm(field?.toLowerCase() ?? "", token);
      terms.push(exclude ? (entry) => !predicate(entry) : predicate);
    }
    return { error: null, matches: (entry) => terms.every((term) => term(entry)) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Invalid query.", matches: () => false };
  }
}

export function filterLogs(
  entries: LogEntry[],
  filters: { serviceIds?: string[]; levels?: LogLevel[]; search?: string; query?: LogQuery; since?: number },
): LogEntry[] {
  const services = filters.serviceIds === undefined ? null : new Set(filters.serviceIds);
  const levels = filters.levels === undefined ? null : new Set(filters.levels);
  const query = filters.query ?? parseLogQuery(filters.search ?? "");
  return entries.filter((entry) =>
    (!services || services.has(entry.sourceId)) &&
    (!levels || levels.has(entry.level)) &&
    query.matches(entry) &&
    (filters.since === undefined || entry.ts === null || entry.ts >= filters.since)
  );
}

/** Pretty-print only when expanded, limiting indentation growth in nested JSON. */
export function formatLogJson(value: unknown): string {
  const ancestors = new WeakSet<object>();
  function bounded(item: unknown, depth: number): unknown {
    if (item === null || typeof item !== "object") return item;
    if (depth >= 12) return "… maximum JSON depth reached";
    if (ancestors.has(item)) return "… circular reference";
    ancestors.add(item);
    const result = Array.isArray(item)
      ? item.map((child) => bounded(child, depth + 1))
      : Object.fromEntries(Object.entries(item).map(([key, child]) => [key, bounded(child, depth + 1)]));
    ancestors.delete(item);
    return result;
  }

  const formatted = JSON.stringify(bounded(value, 0), null, 2) ?? "";
  const limit = 32_768;
  const marker = "\n… formatted JSON truncated";
  return formatted.length > limit ? formatted.slice(0, limit - marker.length) + marker : formatted;
}
