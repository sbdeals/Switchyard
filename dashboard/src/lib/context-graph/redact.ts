import { containsSwitchyardCredential } from "../credential-pattern";
import { stripAnsi } from "../ansi";
import { isSecretLogKey, urlLogSecrets } from "../log-secret-policy";
import { parseVariables } from "../shared-variables";
import { secretFragments, variableSecrets } from "./secret-fragments";
import type { EnvVarShape, SanitizedLogExcerpt } from "./types";

const MASK = "[REDACTED]";
export type ReceiveRedactor = (redact: (text: string) => string, toolRedact: (text: string) => string) => void;
export const MAX_LOG_SERVICES = 6;
export const MAX_LOG_LINES = 40;
export const MAX_LOG_BYTES = 4096;

export function serverSecrets(): string[] {
  return Object.entries(process.env).flatMap(([key, value]) => {
    if (!value) return [];
    if (key === "SWITCHYARD_AGENT_KITS") {
      // The configuration also contains public project and device IDs.
      // Treating the entire JSON document as secret would reject their scopes.
      const credentials: string[] = [];
      try {
        JSON.parse(value, (name, item: unknown) => {
          if (typeof item === "string" && isSecretLogKey(name)) credentials.push(item);
          return item;
        });
      } catch { return [value]; }
      return credentials;
    }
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

const providerCredential = /\beyJ[\w-]+\.[\w-]+\.[\w.-]+|(?:\bsk-|[rs]k_(?:live|test)_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AKIA|ASIA|AIza|npm_)[\w.-]+/;

function credentialLine(line: string) {
  if (containsSwitchyardCredential(line) || line.includes("switchyard:reference-source") || /switchyard-ai-(?:key|saved):/i.test(line) || line.includes("://")
    || /%[\da-f]{2}|\\u[\da-f]{4}|\/api\/deploy\//i.test(line)
    || /\w["']?\s*=|\b(?:basic|bearer|api[-_ ]?key|token|password|secret|cookie|authorization|session)\s+\S/i.test(line)
    || /[a-z\d+/]{32}|[\w+/-]{48}/i.test(line)
    || providerCredential.test(line)) return true;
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

/** Match values in headers, shell arguments and configuration without hiding
 * unrelated assignments. Consume each value once, including multiline strings. */
function toolFields(text: string, hide: (start: number, end: number) => void) {
  const fields = /(?<![\w./-])([\w.-]+)["']?[ \t]*([=:])[ \t]*|\b(?:Bearer|Basic)\s+|(?:^|\s)(?:--(?:password|token|api-key)\s+|(?:--user|-u)[=\s]+(?=[^\s:]*:))/gi;
  const quoted = /"(?:\\[\s\S]|[^"\\])*"|'(?:''|[^'])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60/y;
  const word = /(?:\\[\s\S]|[^\s"'<>\\;&|])+/y;
  const header = /[^\r\n"'<>]+/y;
  const scalar = /[^\r\n"',}]+/y;
  const query = /[^&#\s"'<>]+/y;
  const block = /(?:[|>][+-]?\d*[ \t]*(?:#[^\r\n]*)?)?(?:\r\n?|\n)/y;
  const row = /([ \t]*)([^\r\n]*)(?:\r\n?|\n|$)/y;
  let match;
  while ((match = fields.exec(text))) {
    const [, key, separator] = match;
    if (key && !isSecretLogKey(key) && !/cookie|session|^(?:pwd|sig|signature|dsn)$|(?:^|[-_])signature$/i.test(key)) continue;
    const start = fields.lastIndex;
    block.lastIndex = start;
    if (block.test(text)) {
      // Folded headers and YAML block values. Resume at the next sibling.
      const before = text.slice(text.lastIndexOf("\n", match.index) + 1, match.index);
      const indent = before.length - before.trimStart().length;
      let end = block.lastIndex;
      row.lastIndex = end;
      while (end < text.length) {
        const line = row.exec(text);
        if (!line || (line[2] && line[1].length <= indent)) break;
        end = row.lastIndex;
      }
      let last = end;
      while (last > start && /[\r\n]/.test(text[last - 1])) last--;
      hide(start, last);
      fields.lastIndex = end;
      continue;
    }
    if (/["'\x60]/.test(text[start] ?? "")) {
      quoted.lastIndex = start;
      const end = quoted.test(text) ? quoted.lastIndex : text.length + 1;
      hide(start + 1, end - 1);
      fields.lastIndex = end;
      continue;
    }
    const previous = text[match.index - 1] ?? "";
    const value = key && /[?&]/.test(previous) ? query
      : key && (/cookie|authorization/i.test(key) || separator === "=" && /["']/.test(previous)) ? header
      : separator === ":" ? scalar : word;
    value.lastIndex = start;
    if (value.test(text)) {
      hide(start, value.lastIndex);
      fields.lastIndex = value.lastIndex;
    }
  }
}

/** For user-visible tool data only. Keep ordinary code, line endings and URLs
 * verbatim. Mask ranges in the original text so overlapping literals cannot
 * obscure a credential field or expand a previous replacement. */
export function toolRedactor(secrets: readonly string[]) {
  const literals = new Set<string>();
  for (const value of secretFragments(secrets)) {
    literals.add(value);
    literals.add(JSON.stringify(value).slice(1, -1));
    try { literals.add(encodeURIComponent(value)); } catch { /* unpaired surrogate */ }
  }
  const tokens = new RegExp(providerCredential, "g");
  const redact = (input: string): string => {
    if (input.length > 512 * 1024 || literals.size > 8192 || literals.has(input)) return MASK;
    const text = withoutPem(input);
    let hidden: Uint8Array | undefined;
    const hide = (start: number, end: number) => {
      (hidden ??= new Uint8Array(text.length)).fill(1, start, end);
    };
    toolFields(text, hide);
    for (const pattern of [
      tokens, /sy_(?:pair|device|team|mcp)_[\w-]{16,}/gi, /switchyard-ai-(?:key|saved):[\w-]+/gi,
      /switchyard:reference-source:[^\r\n]*/gi, /(?<=\/api\/deploy\/)[^/?#\s"'<>]+/gi,
    ]) {
      for (const match of text.matchAll(pattern)) hide(match.index, match.index + match[0].length);
    }
    // Also cover drivers accepting unescaped ? or # inside a DSN password.
    for (const match of text.matchAll(/:\/\/([^\s"'<>]+)/g)) {
      const at = match[1].lastIndexOf("@");
      if (at < 0 || !/^[^/?#:]*(?::|@)/.test(match[1])) continue;
      const start = match.index + 3;
      hide(start, start + at);
    }
    for (const value of literals) {
      // Short stored settings (e.g. PORT=0) must not corrupt unrelated IDs.
      const short = value.length < 6 && /^[\w.-]+$/.test(value);
      for (let i = text.indexOf(value); i >= 0; i = text.indexOf(value, i + value.length)) {
        const end = i + value.length;
        if (!short || !/[\w.-]/.test((text[i - 1] ?? "") + (text[end] ?? ""))) hide(i, end);
      }
    }
    if (!hidden) return text;
    const parts: string[] = [];
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      if (!hidden[i]) continue;
      parts.push(text.slice(start, i), MASK);
      while (hidden[i + 1]) i++;
      start = i + 1;
    }
    return parts.join("") + text.slice(start);
  };
  return (input: string) => {
    // Check for credentials split by hidden controls. Keep safe controls in
    // the original text so the review can show their precise escaped form.
    if (/[^\P{Cc}\r\n\t]|[\p{Cf}\p{Zl}\p{Zp}]/u.test(input)) {
      const visible = plainText(input);
      if (visible !== input && redact(visible) !== visible) return MASK;
    }
    const result = redact(input);
    if (!/%[\da-f]{2}|\\u[\da-f]{4}/i.test(result)) return result;
    // Keep normal URL escapes intact. Test encoded words separately so a
    // percent-encoded credential cannot suppress the rest of a command.
    return result.replace(/[^\s"'<>]+/g, word => {
      let decoded = word;
      for (let i = 0; i < 2 && /%[\da-f]{2}|\\u[\da-f]{4}/i.test(decoded); i++) {
        decoded = decoded.replace(/(?:%[\da-f]{2})+|\\u[\da-f]{4}/gi, part => {
          try { return part[0] === "%" ? decodeURIComponent(part) : String.fromCharCode(parseInt(part.slice(2), 16)); }
          catch { return part; }
        });
        if (decoded !== word && redact(decoded) !== decoded) return MASK;
      }
      return word;
    });
  };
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
