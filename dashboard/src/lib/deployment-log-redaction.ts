import { parseAnsi, type AnsiStyle } from "./ansi";
import { createErrorRedactor } from "./error-redaction";

function colorCodes(color: string | undefined, background = false): number[] {
  if (!color) return [];
  const hex = color.match(/^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i);
  const rgb = color.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
  const values = hex ? hex.slice(1).map((value) => parseInt(value, 16)) : rgb?.slice(1).map(Number);
  return values ? [background ? 48 : 38, 2, ...values] : [];
}

function sgr(style: AnsiStyle): string {
  const codes = [
    ...(style.fontWeight ? [1] : []),
    ...(style.opacity ? [2] : []),
    ...(style.fontStyle ? [3] : []),
    ...(style.textDecoration ? [4] : []),
    ...colorCodes(style.color),
    ...colorCodes(style.backgroundColor, true),
  ];
  return codes.length ? `\u001b[${codes.join(";")}m` : "";
}

/** Remove control payloads before redaction, including ANSI inserted inside secrets.
 * Pass a prepared redactor when masking many lines with the same secrets. */
export function redactDeploymentLog(
  logs: string,
  secrets: readonly string[] | ReturnType<typeof createErrorRedactor> = [],
): string {
  const parsed = parseAnsi(logs);
  // A bounded upstream tail can start halfway through a PEM. Suppress that
  // leading fragment through its END marker before handling complete blocks.
  const firstEnd = parsed.text.search(/-----END [^-\r\n]*PRIVATE KEY-----/);
  const firstBegin = parsed.text.search(/-----BEGIN [^-\r\n]*PRIVATE KEY-----/);
  const withoutLeadingKey = firstEnd >= 0 && (firstBegin < 0 || firstEnd < firstBegin)
    ? parsed.text.replace(/^[\s\S]*?-----END [^-\r\n]*PRIVATE KEY-----/, "***") : parsed.text;
  const withoutKeys = withoutLeadingKey.replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/g, "***")
    .replace(/(["'](?:[\w-]*[_-])?(?:token|secret|password|api[_-]?key|private[_-]?key)["']\s*:\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi, "$1\"***\"");
  // Structural scrubbing must precede literal secrets: a secret such as
  // "password" must not hide a field name before its unknown value is removed.
  const redact = typeof secrets === "function" ? secrets : createErrorRedactor(secrets, "");
  const redacted = redact(withoutKeys);
  // Redact against the complete visible text, so a credential split across
  // multiple colored spans cannot escape matching. Changed text is plain.
  if (redacted !== parsed.text) return redacted;
  return parsed.spans.map((span) => {
    const prefix = sgr(span.style);
    return prefix ? `${prefix}${span.text}\u001b[0m` : span.text;
  }).join("");
}
