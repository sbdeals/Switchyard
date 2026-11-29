import { UserError } from "./errors.js";

export interface DotenvAssignment {
  key: string;
  start: number;
  end: number;
  valueStart: number;
  valueEnd: number;
  comment: string;
}

const QUOTED_VALUE = /^(?:"(?:\\"|[^"])*"|'(?:\\'|[^'])*'|`(?:\\`|[^`])*`)(?=[ \t]*(?:#[^\r\n]*)?(?:\r\n|\r|\n|$))/;

function lineBoundary(env: string, start: number): { lineEnd: number; end: number } {
  const offset = env.slice(start).search(/[\r\n]/);
  const lineEnd = offset < 0 ? env.length : start + offset;
  const end = lineEnd < env.length ? lineEnd + (env.startsWith("\r\n", lineEnd) ? 2 : 1) : lineEnd;
  return { lineEnd, end };
}

/** Keep offsets into the original text so edits never reformat unrelated lines. */
export function dotenvAssignments(env: string, requireClosedQuotes = true): DotenvAssignment[] {
  const result: DotenvAssignment[] = [];
  let start = 0;
  while (start < env.length) {
    let { lineEnd, end } = lineBoundary(env, start);
    // Existing dotenv keys are broader than the portable names accepted by set.
    const match = /^[ \t\uFEFF]*(?:export[ \t]+)?([\w.-]+)(?:[ \t]*=[ \t]*|:[ \t]+)/.exec(env.slice(start, lineEnd));
    if (!match) {
      start = end;
      continue;
    }
    const assignmentStart = start === 0 && env.startsWith("\uFEFF") ? start + 1 : start;
    const valueStart = start + match[0].length;
    let valueEnd: number;
    const quote = env[valueStart];
    const startsQuote = quote === '"' || quote === "'" || quote === "`";
    const quoted = startsQuote ? QUOTED_VALUE.exec(env.slice(valueStart)) : null;
    if (startsQuote && !quoted && requireClosedQuotes) {
      throw new UserError("The application's environment contains an invalid or unterminated quoted value. Fix it in the dashboard before editing variables.");
    }
    if (quoted) {
      valueEnd = valueStart + quoted[0].length;
      ({ lineEnd, end } = lineBoundary(env, valueEnd));
    } else {
      // Dokploy's dotenv parser treats unmatched quotes as literal values.
      // Upload preparation uses this fallback; explicit variable edits stay strict.
      const hash = env.indexOf("#", valueStart);
      valueEnd = hash >= 0 && hash < lineEnd ? hash : lineEnd;
      while (valueEnd > valueStart && /[ \t\r]/.test(env[valueEnd - 1]!)) valueEnd--;
    }
    const commentStart = env.indexOf("#", valueEnd);
    const comment = commentStart >= 0 && commentStart < lineEnd
      ? env.slice(assignmentStart, valueStart).match(/^[ \t]*/)![0] + env.slice(commentStart, end)
      : "";
    result.push({ key: match[1]!, start: assignmentStart, end, valueStart, valueEnd, comment });
    start = end;
  }
  return result;
}
