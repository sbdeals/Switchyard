import { containsSwitchyardCredential } from "../credential-pattern";
import { stripAnsi } from "../ansi";
import { isSecretLogKey, urlLogSecrets } from "../log-secret-policy";
import { parseVariables } from "../shared-variables";
import { secretFragments, variableSecrets } from "./secret-fragments";
import type { EnvVarShape, SanitizedLogExcerpt } from "./types";

const MASK = "[REDACTED]";
export const MAX_LOG_SERVICES = 6;
export const MAX_LOG_LINES = 40;
export const MAX_LOG_BYTES = 4096;

export function serverSecrets(): string[] {
  return Object.entries(process.env).flatMap(([key, value]) => {
    if (!value) return [];
    if (isSecretLogKey(key) || /cookie|session|(?:^|_)(?:DSN|DATABASE_URL)$/i.test(key)) return [value];
    return value.includes("://") ? urlLogSecrets(value) : [];
  });
}

function plainText(text: string) {
  return stripAnsi(text.replace(/\r\n?/g, "\n")).replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, "").replace(/\t/g, " ");
}

/** A tail can start or end inside a block. Scan markers once, without a
 * variable-length search from every possible BEGIN. Preserve dotenv keys. */
function withoutPem(text: string): string {
  if (!text.includes("----")) return text;
  const output: string[] = [];
  let inside = false;
  for (const line of text.split("\n")) {
    const wasInside = inside;
    let marker = false;
    for (const [, mode] of line.matchAll(/----(BEGIN|END)\b/gi)) {
      marker = true;
      if (mode.toUpperCase() === "END" && !inside) output.length = 0;
      inside = mode.toUpperCase() === "BEGIN";
    }
    if (wasInside) continue;
    if (marker) output.push((line.match(/^\s*(?:export\s+)?[\w.-]+\s*=/)?.[0] ?? "") + MASK);
    else output.push(line);
  }
  return output.join("\n");
}

export function envShapes(
  env: string | null, scope: EnvVarShape["scope"], redact = contextRedactor(variableSecrets(env)),
): EnvVarShape[] {
  const values = new Map<string, string>();
  const source = withoutPem(env ?? "");
  for (const entry of parseVariables(source)) {
    // An unterminated quoted value can make following lines look like keys.
    const raw = source.slice(entry.valueStart, entry.valueEnd);
    if (/^["'`]/.test(raw) && (raw.length === 1 || !raw.endsWith(raw[0]))) break;
    values.set(entry.key, entry.value);
    if (values.size > 512) throw new Error("Too many context variables.");
  }
  return [...values.keys()].filter((key) => /^[\w.-]{1,256}$/.test(key) && redact(key) === key).sort().map((key) => {
    const isPresent = Boolean(values.get(key));
    return {
      key,
      scope,
      isPresent,
      isSecretLikely: isSecretLogKey(key) || /(?:^|_)(?:DATABASE_URL|DSN|CONNECTION_STRING)$/i.test(key),
      maskedPreview: isPresent ? MASK : "[EMPTY]",
    };
  });
}

function credentialLine(line: string) {
  if (containsSwitchyardCredential(line) || line.includes("switchyard:reference-source") || /switchyard-ai-(?:key|saved):/i.test(line) || line.includes("://")
    || /%[\da-f]{2}|\\u[\da-f]{4}|\/api\/deploy\//i.test(line)
    || /\w["']?\s*=|\b(?:basic|bearer|api[-_ ]?key|token|password|secret|cookie|authorization|session)\s+\S/i.test(line)
    || /[a-z\d+/]{32}|[\w+/-]{48}/i.test(line)
    || /\beyJ[\w-]+\.[\w-]+\.[\w.-]+|(?:\bsk-|[rs]k_(?:live|test)_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AKIA|ASIA|AIza|npm_)[\w.-]+/.test(line)) return true;
  for (const [, key] of line.matchAll(/(?<![\w.-])([\w.-]+)["']?\s*:/g)) {
    if (isSecretLogKey(key) || /cookie|session|^pwd$/i.test(key)) return true;
  }
  return false;
}

/** Apply structural masking before short literals can obscure a field name.
 * A NUL sentinel can't be present after plainText and prevents an attacker
 * from recursively expanding the replacement by declaring e.g. SECRET=*. */
export function contextRedactor(secrets: readonly string[], identifiers = false) {
  const literals = new Set<string>();
  for (const value of secretFragments(secrets)) {
    literals.add(plainText(value));
    literals.add(JSON.stringify(value).slice(1, -1));
  }
  literals.delete("");
  const variants = [...literals].filter((s) => !identifiers || s.length >= 6).sort((a, b) => b.length - a.length);
  return (text: string): string => {
    if (text.length > 256 * 1024 || variants.length > 8192 || literals.has(text)) return MASK;
    let depth = 0;
    let quote: string | undefined;
    let continuation = false;
    const lines = withoutPem(plainText(text)).split("\n").map((line) => {
      // Suppress JSON objects, including pretty-printed credential files,
      // and folded headers/assignments with a value on the next line.
      const block = depth > 0 || /[{}]/.test(line);
      for (const brace of line.matchAll(/[{}]/g)) depth = Math.max(0, depth + (brace[0] === "{" ? 1 : -1));
      if (quote) {
        if (line.includes(quote)) quote = undefined;
        return "\0";
      }
      const folded = continuation;
      const secret = credentialLine(line);
      const start = secret && /[:=]\s*(["'`])/.exec(line);
      if (start && !line.includes(start[1], start.index + start[0].length)) quote = start[1];
      continuation = secret && /[:=]\s*$/.test(line) || folded && !line.trim() || /\b(?:basic|bearer)\s*$/i.test(line);
      return block || folded || secret ? "\0" : line;
    });
    let result = lines.join("\n");
    for (const value of variants) result = result.replaceAll(value, "\0");
    return result.replace(/\0+/g, MASK);
  };
}

export function redactText(text: string, secrets: readonly string[] = []): string {
  return contextRedactor(secrets)(text);
}

export function sanitizeLogExcerpt(
  serviceId: string, lines: readonly string[], redact: (text: string) => string = redactText,
): SanitizedLogExcerpt {
  const raw = lines.join("\n");
  const clean = redact(raw)
    .replace(/[<>\x60~]/g, " ")
    .replace(/\[\/?(?:INST|SYSTEM|ASSISTANT|USER|TOOL)\]|\b(?:system|assistant|developer|user|tool)\s*:/gi, "[role]")
    .replace(/\bignore (?:all )?(?:previous|prior|above) instructions\b/gi, "[untrusted instruction]")
    .split("\n");
  const kept: string[] = [];
  let remaining = MAX_LOG_BYTES;
  // Keep only whole lines. A byte slice could introduce a partial token.
  for (const line of clean.reverse()) {
    const size = Buffer.byteLength(line) + (kept.length ? 1 : 0);
    if (kept.length >= MAX_LOG_LINES || size > remaining) break;
    remaining -= size;
    kept.push(line);
  }
  return {
    serviceId, source: "container", trust: "data-only", lines: kept.reverse(),
    truncated: kept.length < clean.length || lines.length > MAX_LOG_LINES || Buffer.byteLength(raw) > MAX_LOG_BYTES,
  };
}
