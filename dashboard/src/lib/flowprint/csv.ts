import { InputError, normalizeRows } from "./normalize";
import { MAX_EVENTS, type FlowEvent, type Mapping } from "./types";

export const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** Browser-only file path. Fail on malformed quoting or shifted columns so
 * unrelated data can never slide into a mapped field. */
export function parseCsvFile(text: string): { columns: string[]; rows: string[][] } {
  if (text.length > MAX_FILE_BYTES || new TextEncoder().encode(text).length > MAX_FILE_BYTES) {
    throw new InputError("Choose a CSV of 2 MiB or less.");
  }
  if (text.includes("\0") || text.includes("\uFFFD")) throw new InputError("Choose a UTF-8 CSV file.");
  let i = text.startsWith("\uFEFF") ? 1 : 0;
  let columns: string[] = [];
  const rows: string[][] = [];
  while (i < text.length) {
    if (text[i] === "\n" || text[i] === "\r") {
      i++;
      continue;
    }
    const where = columns.length ? `Data row ${rows.length + 1}` : "The header";
    const row: string[] = [];
    for (;;) {
      if (row.length >= 100) throw new InputError("Choose a CSV with at most 100 columns.");
      const quoted = text[i] === '"';
      if (quoted) i++;
      const start = i;
      if (quoted) {
        while (i < text.length) {
          if (text[i] !== '"') i++;
          else if (text[i + 1] === '"') i += 2;
          else break;
        }
        if (i === text.length) throw new InputError(`${where} has an unclosed quote.`);
        row.push(text.slice(start, i).replaceAll('""', '"'));
        i++;
      } else {
        while (i < text.length && !',\r\n"'.includes(text[i])) i++;
        row.push(text.slice(start, i));
      }
      if (i === text.length || text[i] === "\n" || text[i] === "\r") break;
      if (text[i] !== ",") throw new InputError(`${where} has a misplaced quote.`);
      i++;
    }
    if (!columns.length) {
      columns = row.map((column) => column.trim());
      if (columns.length < 3 || columns.some((name) => !name || name.length > 128 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) ||
          new Set(columns).size !== columns.length) {
        throw new InputError("Use a header with at least three short, distinct column names.");
      }
    } else {
      if (rows.length >= MAX_EVENTS) throw new InputError("Choose at most 10,000 events.");
      if (row.length !== columns.length) throw new InputError(`${where} has a different number of fields than the header.`);
      rows.push(row);
    }
  }
  if (!rows.length) throw new InputError("Choose a CSV with a header and event rows.");
  return { columns, rows };
}

/** Prefer a business identifier over the primary key of an individual event. */
export function suggestMapping(columns: string[]): Mapping {
  const keys = columns.map((column) => column.toLowerCase().replace(/[ _-]/g, ""));
  const find = (names: string[]) => {
    for (const name of names) {
      const index = keys.indexOf(name);
      if (index >= 0) return columns[index];
    }
    return "";
  };
  return {
    id: find(["caseid", "orderid", "repairid", "jobid", "ticketid", "requestid", "case", "order", "id"]),
    stage: find(["stage", "activity", "status", "step", "eventname", "event", "state", "action"]),
    at: find(["timestamp", "occurredat", "eventtime", "eventat", "at", "createdat", "time", "datetime", "date"]),
  };
}

export function mapCsv(data: ReturnType<typeof parseCsvFile>, mapping: Mapping): FlowEvent[] {
  const indexes = [mapping.id, mapping.stage, mapping.at].map((name) => data.columns.indexOf(name));
  if (indexes.includes(-1) || new Set(indexes).size !== 3) throw new InputError("Choose three different columns.");
  return normalizeRows(data.rows.map((row) => indexes.map((index) => row[index])));
}
