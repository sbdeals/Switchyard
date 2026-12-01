import { UserError } from "./errors.js";

export interface DotenvAssignment {
  key: string;
  start: number;
  end: number;
  valueStart: number;
  valueEnd: number;
  comment: string;
}

const QUOTED_VALUE = /^(?:"(?:\\"|[^"])*"|'(?:\\'|[^'])*'|`(?:\\`|[^`])*`)$/;

function lineBoundary(env: string, start: number): { lineEnd: number; end: number } {
  const offset = env.slice(start).search(/[\r\n]/);
  const lineEnd = offset < 0 ? env.length : start + offset;
  const end = lineEnd < env.length ? lineEnd + (env.startsWith("\r\n", lineEnd) ? 2 : 1) : lineEnd;
  return { lineEnd, end };
}

/** Keep offsets into the original text so edits never reformat unrelated lines. */
export function dotenvAssignments(env: string, requireClosedQuotes = true): DotenvAssignment[] {
  // Match Dokploy's dotenv grammar, including whitespace/newlines between a
  // key, separator and opening quote. Keep offsets in the original CRLF text.
  const line = /^(\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:(?:\r\n|\s)))(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?$/gm;
  const result: DotenvAssignment[] = [];
  for (const match of env.matchAll(line)) {
    const prefix = match[1]!;
    const indentation = prefix.match(/^\s*/)![0];
    let start = match.index + Math.max(indentation.lastIndexOf("\r"), indentation.lastIndexOf("\n")) + 1;
    if (start === 0 && env.startsWith("\uFEFF")) start++;
    const raw = match[3] ?? "";
    const literal = raw.trim();
    const valueStart = match.index + prefix.length + (literal ? raw.length - raw.trimStart().length : 0);
    const valueEnd = valueStart + literal.length;
    if (requireClosedQuotes && /^["'`]/.test(literal) && !QUOTED_VALUE.test(literal)) {
      throw new UserError("The application's environment contains an invalid or unterminated quoted value. Fix it in the dashboard before editing variables.");
    }
    const { lineEnd, end } = lineBoundary(env, valueEnd);
    const commentOffset = env.slice(valueEnd, lineEnd).indexOf("#");
    const comment = commentOffset >= 0
      ? env.slice(start, valueStart).match(/^[ \t]*/)![0] + env.slice(valueEnd + commentOffset, end)
      : "";
    result.push({ key: match[2]!, start, end, valueStart, valueEnd, comment });
  }
  return result;
}
