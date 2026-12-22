import { variableValues } from "./shared-variables";

export interface DotenvRawIssue {
  line: number;
  message: string;
}

export interface DotenvRawResult {
  variables: Record<string, string>;
  errors: DotenvRawIssue[];
  warnings: DotenvRawIssue[];
}

interface DotenvAssignment {
  key: string;
  value: string;
  start: number;
  end: number;
  valueStart: number;
  valueEnd: number;
  comment: string;
}

// Dokploy reads variables with dotenv: a quote after a backslash doesn't end a value if another one follows.
const QUOTED_VALUE = /("(?:\\"|[^"])*"|'(?:\\'|[^'])*'|`(?:\\`|[^`])*`)[^\S\r\n]*(?:#[^\r\n]*)?(?=\r?\n|$)/y;

function scanDotenvRaw(text: string) {
  let offset = 0;
  const lines = text.split("\n").map((source, index, all) => {
    const newline = index === all.length - 1 ? "" : source.endsWith("\r") ? "\r\n" : "\n";
    const start = offset;
    offset += source.length + (newline ? 1 : 0);
    return { source: newline === "\r\n" ? source.slice(0, -1) : source, start, newline };
  });
  const variables = new Map<string, string>();
  const errors: DotenvRawIssue[] = [];
  const warnings: DotenvRawIssue[] = [];
  const assignments: DotenvAssignment[] = [];

  for (let index = 0; index < lines.length; index++) {
    const line = index + 1;
    const firstLine = lines[index];
    const source = firstLine.source.trimStart();
    if (!source || source.startsWith("#")) continue;

    const assignment = source.replace(/^export\s+/, "");
    const separator = assignment.indexOf("=");
    if (separator < 0) {
      errors.push({ line, message: "Expected KEY=value." });
      continue;
    }

    const key = assignment.slice(0, separator).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      errors.push({ line, message: "Invalid key. Use letters, numbers and underscores; start with a letter or underscore." });
      continue;
    }

    const remainder = assignment.slice(separator + 1).trimStart();
    const valueStart = firstLine.start + firstLine.source.length - remainder.length;
    let valueEnd = valueStart;
    let value = "";
    const quote = remainder[0];
    if (quote === '"' || quote === "'" || quote === "`") {
      QUOTED_VALUE.lastIndex = valueStart;
      const quoted = QUOTED_VALUE.exec(text)?.[1];
      const closing = quoted ? valueStart + quoted.length - 1 : text.indexOf(quote, valueStart + 1);
      while (index + 1 < lines.length && (closing < 0 || lines[index + 1].start <= closing)) index++;
      if (!quoted) {
        errors.push({ line, message: closing < 0 ? "Unclosed quoted value." : "Unexpected text after quoted value." });
        continue;
      }
      valueEnd = closing + 1;
      value = quoted.slice(1, -1).replace(/\r\n/g, "\n");
      if (quote === '"') value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
    } else {
      value = remainder.split("#", 1)[0].trimEnd();
      valueEnd = valueStart + value.length;
    }

    if (variables.has(key)) {
      warnings.push({ line, message: `Duplicate key ${key}; the last value wins.` });
    }
    variables.set(key, value);
    const lastLine = lines[index];
    const lineEnd = lastLine.start + lastLine.source.length;
    const trailing = text.slice(valueEnd, lineEnd);
    const commentIndex = trailing.indexOf("#");
    assignments.push({
      key,
      value,
      start: firstLine.start,
      end: lineEnd + lastLine.newline.length,
      valueStart,
      valueEnd,
      comment: commentIndex < 0 ? "" : firstLine.source.slice(0, firstLine.source.length - source.length) + trailing.slice(commentIndex) + lastLine.newline,
    });
  }

  return { variables: Object.fromEntries(variables), errors, warnings, assignments };
}

/** Parse dotenv without expanding references. Source spans stay internal to row edits. */
export function parseDotenvRaw(text: string): DotenvRawResult {
  const { variables, errors, warnings } = scanDotenvRaw(text);
  return { variables, errors, warnings };
}

/**
 * Dokploy hands quotes and backslashes to the app as they are written; only \n and \r mean something,
 * in double quotes. So write a value in the first way that gives it back and leaves the other lines alone.
 */
function writeValue(text: string, key: string, value: string, place: (written: string) => string): string {
  const doubleQuoted = `"${value.replace(/\n/g, "\\n").replace(/\r/g, "\\r")}"`;
  const ways = !/[\s#"'`\\]/.test(value) ? [value]
    : !/["\\]/.test(value) ? [doubleQuoted]
      : [value, `'${value}'`, `\`${value}\``, doubleQuoted];
  const readers = [variableValues, (source: string) => parseDotenvRaw(source).variables].map((read) => ({ read, before: read(text) }));
  const next = ways.map(place).find((candidate) => readers.every(({ read, before }) => {
    const after = read(candidate);
    return after[key] === value && Object.keys({ ...before, ...after }).every((name) => name === key || after[name] === before[name]);
  }));
  if (next === undefined) {
    throw new Error("This value can't be stored: it mixes several kinds of quotes or backslashes with a # or a line break.");
  }
  return next;
}

/** Canonical dotenv text; quotes protect whitespace and comments. */
export function serializeDotenvRaw(variables: Record<string, string>): string {
  return Object.entries(variables).reduce((text, [key, value]) => appendDotenvKey(text, key, value), "");
}

/** Edit only the last (effective) occurrence; unchanged values retain their exact text. */
export function setDotenvValue(text: string, key: string, value: string): string {
  const parsed = scanDotenvRaw(text);
  if (parsed.errors.length) return text;
  const assignment = parsed.assignments.findLast((entry) => entry.key === key);
  if (!assignment || assignment.value === value) return text;
  return writeValue(text, key, value, (written) => text.slice(0, assignment.valueStart) + written + text.slice(assignment.valueEnd));
}

/** Remove every occurrence so an earlier duplicate cannot become effective. Keep comments. */
export function removeDotenvKey(text: string, key: string): string {
  const parsed = scanDotenvRaw(text);
  if (parsed.errors.length) return text;
  for (const assignment of parsed.assignments.filter((entry) => entry.key === key).reverse()) {
    text = text.slice(0, assignment.start) + assignment.comment + text.slice(assignment.end);
  }
  return text;
}

/** Append a new key without rewriting existing bytes, using the document's newline style. */
export function appendDotenvKey(text: string, key: string, value: string): string {
  const parsed = scanDotenvRaw(text);
  if (parsed.errors.length || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || Object.hasOwn(parsed.variables, key)) return text;
  const newline = text.match(/\r\n|\n/)?.[0] ?? "\n";
  const separator = text && !text.endsWith("\n") ? newline : "";
  const ending = text.endsWith("\n") ? newline : "";
  return writeValue(text, key, value, (written) => `${text}${separator}${key}=${written}${ending}`);
}

/** Return only key names so previews never need to expose secret values. */
export function diffDotenvRaw(before: Record<string, string>, after: Record<string, string>) {
  return {
    added: Object.keys(after).filter((key) => !Object.hasOwn(before, key)),
    changed: Object.keys(after).filter((key) => Object.hasOwn(before, key) && before[key] !== after[key]),
    removed: Object.keys(before).filter((key) => !Object.hasOwn(after, key)),
  };
}
