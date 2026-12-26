import { stripAnsi } from "../ansi";
import { createTextRedactor } from "../error-redaction";
import { isSecretLogKey } from "../log-secret-policy";
import { variableValues } from "../shared-variables";
import type { EnvVarShape, SanitizedLogExcerpt } from "./types";

const MASK = "[REDACTED]";
export const MAX_LOG_SERVICES = 6;
export const MAX_LOG_LINES = 40;
export const MAX_LOG_BYTES = 4096;

export function envShapes(env: string | null, scope: EnvVarShape["scope"]): EnvVarShape[] {
  const values = variableValues(env ?? "");
  // Malformed dotenv and pasted credentials can parse as names. Accept only
  // bounded identifiers that pass the same standalone token checks as prose.
  return Object.keys(values).filter((key) => /^[\w.-]{1,256}$/.test(key) && redactText(key) === key).sort().map((key) => {
    const isPresent = Boolean(values[key]);
    return {
      key,
      scope,
      isPresent,
      isSecretLikely: isSecretLogKey(key) || /(?:^|_)(?:DATABASE_URL|DSN|CONNECTION_STRING)$/i.test(key),
      maskedPreview: isPresent ? MASK : "[EMPTY]",
    };
  });
}

/** Apply both structural and literal masking before taking any excerpt. */
export function contextRedactor(secrets: readonly string[]) {
  const literals = secrets.flatMap((value) => value.split(/\r?\n/));
  const redact = createTextRedactor([...secrets, ...literals], MASK);
  return (text: string): string => {
    // Don't interpret carriage returns as progress overwrites. They can be used
    // to hide a PEM marker. Remove zero-width and bidirectional controls too.
    const plain = stripAnsi(text.replace(/\r\n?/g, "\n")).replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, "");
    // A Docker tail may begin or end inside a key or certificate.
    const blocks = plain.replace(/-----BEGIN [^\r\n]*?-----[\s\S]*?(?:-----END [^\r\n]*?-----|$)/gi, MASK)
      .replace(/^[\s\S]*?-----END [^\r\n]*?-----/i, MASK);
    // Do not echo URL paths, userinfo, headers, assignment values or recognizable
    // standalone credentials. Process structure before masking short literals.
    const structural = blocks.split("\n").map((line) => {
      if (line.includes("switchyard:reference-source")
        || /\w["']?\s*=|\b(?:basic|bearer|api[-_ ]?key|token|password|secret)\s+\S/i.test(line)
        || /\b(?:eyJ[\w-]+\.[\w-]+\.[\w.-]+|(?:sk-|[rs]k_(?:live|test)_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AKIA|ASIA|AIza|npm_)[\w.-]+)/.test(line)) return MASK;
      for (const [, key] of line.matchAll(/(?<![\w.-])([\w.-]+)["']?\s*:/g)) {
        if (isSecretLogKey(key) || /^(?:set-)?cookie$/i.test(key)) return MASK;
      }
      if (line.includes("://") && line.includes("@")) return MASK;
      return line.replace(/\b[a-z][a-z\d+.-]{0,31}:\/\/\S+/gi, MASK);
    });
    return redact(structural.join("\n"));
  };
}

export function redactText(text: string, secrets: readonly string[] = []): string {
  return contextRedactor(secrets)(text);
}

export function sanitizeLogExcerpt(
  serviceId: string, lines: readonly string[], redact: (text: string) => string = redactText,
): SanitizedLogExcerpt {
  const clean = redact(lines.join("\n"))
    .replace(/[<>\x60~]/g, " ")
    .replace(/\[\/?(?:INST|SYSTEM|ASSISTANT|USER|TOOL)\]|\b(?:system|assistant|developer|user|tool)\s*:/gi, "[role]")
    .replace(/\bignore (?:all )?(?:previous|prior|above) instructions\b/gi, "[untrusted instruction]")
    .replace(/\t/g, " ")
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
  return { serviceId, source: "container", trust: "data-only", lines: kept.reverse(), truncated: kept.length < clean.length };
}
