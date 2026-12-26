import type { Entry, Source } from "./types.js";

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 5000;
const MAX_COLUMNS = 64;
const MAX_FIELD = 512;

/** Safe to show in the UI. Never echo ledger contents or parser exceptions. */
export class IngestError extends Error {}

function invalid(message: string): never {
  throw new IngestError(message);
}

// Keep quotes and newlines inside quoted fields. A quote may open only at
// the start of a cell and only a delimiter or EOF may follow a closing quote.
function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let closed = false;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === undefined) invalid("Unclosed CSV quote.");
      if (c !== '"') {
        field += c;
      } else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (c === "," || c === "\n" || c === "\r" || c === undefined) {
      if (row.length >= MAX_COLUMNS) invalid("Too many columns.");
      row.push(field);
      field = "";
      closed = false;
      if (c === ",") continue;
      if (c === "\r" && text[i + 1] === "\n") i++;
      if (row.length > 1 || row[0].trim()) rows.push(row);
      if (rows.length > MAX_ROWS + 1) invalid("Maximum 5,000 rows per ledger.");
      row = [];
    } else if (closed) {
      invalid("Unexpected characters after a CSV quote.");
    } else if (c === '"') {
      if (field) invalid("Unexpected CSV quote.");
      quoted = true;
    } else {
      field += c;
    }
    if (field.length > MAX_FIELD) invalid("Fields cannot exceed 512 characters.");
  }
  return rows;
}

function columnName(source: Source, raw: string): string {
  const name = raw.trim().toLowerCase().replace(/[ _-]+/g, "");
  switch (name) {
    case "transactionid":
      return "id";
    case "invoiceid":
    case "invoicenumber":
      return source === "invoices" ? "id" : "ref";
    case "payoutid":
    case "orderid":
      return source === "payouts" ? "id" : "ref";
    case "reference":
    case "invoiceref":
      return "ref";
    case "payee":
    case "merchant":
      return "vendor";
    case "memo":
      return "description";
    default:
      return name;
  }
}

function columns(source: Source, keys: string[], where: string): string[] {
  if (keys.length > MAX_COLUMNS) invalid(`${where}: too many columns.`);
  if (keys.some(key => key.length > MAX_FIELD || key.includes("\0"))) {
    invalid(`${where}: invalid column name.`);
  }
  const names = keys.map(key => columnName(source, key));
  if (names.includes("") || new Set(names).size !== names.length) {
    invalid(`${where}: empty or duplicate column.`);
  }
  if (!names.includes("id") || !names.includes("date") ||
      (!names.includes("amount") && !names.includes("amountcents"))) {
    invalid(`${where}: id, date and amount are required.`);
  }
  for (const name of ["amount", "fee"]) {
    if (names.includes(name) && names.includes(name + "cents")) {
      invalid(`${where}: use either ${name} or ${name}Cents.`);
    }
  }
  return names;
}

function field(value: unknown, row: number): string {
  if (value === null) return "";
  if (typeof value !== "string" && typeof value !== "number") {
    invalid(`Row ${row}: use text or numbers for fields.`);
  }
  if (typeof value === "number" && !Number.isFinite(value)) invalid(`Row ${row}: invalid number.`);
  const text = String(value);
  if (text.length > MAX_FIELD || text.includes("\0")) {
    invalid(`Row ${row}: invalid field or more than 512 characters.`);
  }
  return text.trim();
}

// Parse the two decimal places separately. Never round fractional cents,
// use floating point multiplication on a decimal amount or guess a locale.
function money(value: string, cents: boolean, row: number): number {
  const parts = /^([+-]?)(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?$/.exec(value);
  if (!parts || (cents && parts[3])) invalid(`Row ${row}: invalid amount or fee.`);
  const whole = Number(parts[2].replaceAll(",", ""));
  const amount = cents ? whole : whole * 100 + Number((parts[3] ?? "").padEnd(2, "0"));
  if (amount > 100_000_000_000) invalid(`Row ${row}: amount or fee exceeds the limit.`);
  return parts[1] === "-" && amount ? -amount : amount;
}

function entry(source: Source, keys: string[], values: unknown[], row: number): Entry {
  if (values.length !== keys.length) invalid(`Row ${row}: wrong number of columns.`);
  const data = new Map(keys.map((key, index) => [key, field(values[index], row)]));
  const id = data.get("id");
  const date = data.get("date");
  if (!id) invalid(`Row ${row}: a valid id is required.`);
  for (const key of ["id", "ref"]) {
    const value = values[keys.indexOf(key)];
    if (typeof value === "number" && !Number.isSafeInteger(value)) {
      invalid(`Row ${row}: quote long numeric IDs and references.`);
    }
  }
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) {
    invalid(`Row ${row}: use a valid YYYY-MM-DD date.`);
  }
  const amountCents = money(data.get("amount") ?? data.get("amountcents") ?? "", data.has("amountcents"), row);
  if (!amountCents) invalid(`Row ${row}: amount cannot be zero.`);
  const record: Entry = { id, date, amountCents };
  for (const key of ["vendor", "description", "ref"] as const) {
    const value = data.get(key);
    if (value) record[key] = value;
  }
  const fee = data.get("fee") ?? data.get("feecents");
  if (fee) {
    const feeCents = money(fee, data.has("feecents"), row);
    if (source !== "payouts" || feeCents < 0 || feeCents >= amountCents) {
      invalid(`Row ${row}: a fee must be nonnegative and less than the gross payout.`);
    }
    record.feeCents = feeCents;
  }
  return record;
}

// JSON.parse keeps only the last value for a repeated property. The supported
// format is flat, so compare the number of member delimiters outside strings
// with the surviving keys before accepting any records.
function parseJsonLedger(source: Source, text: string): unknown {
  let members = 0, depth = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === "\\") i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted) {
      if (text[i] === ":") members++;
      else if (text[i] === "[" || text[i] === "{") depth++;
      else if (text[i] === "]" || text[i] === "}") depth--;
      if (depth > 2) invalid("Expected a flat JSON array of records.");
    }
  }
  let rows: unknown;
  try {
    // Node 22 supplies the original token to the reviver. Parse monetary
    // values from that token so floating point cannot erase sub-cent digits.
    rows = JSON.parse(text, (key, value, context?: { source?: string }) => {
      if (typeof value !== "number" || !context?.source) return value;
      const name = columnName(source, key);
      if (["amount", "amountcents", "fee", "feecents"].includes(name)) return context.source;
      if ((name === "id" || name === "ref") && !/^-?\d+$/.test(context.source)) {
        invalid("Quote non-integer IDs and references.");
      }
      return value;
    });
  } catch (error) {
    if (error instanceof IngestError) throw error;
    invalid("Invalid JSON ledger.");
  }
  if (Array.isArray(rows)) {
    if (rows.length > MAX_ROWS) invalid("Maximum 5,000 rows per ledger.");
    for (const record of rows) {
      if (record && typeof record === "object") members -= Object.keys(record).length;
    }
    if (members > 0) invalid("Duplicate column or nested record in JSON ledger.");
  }
  return rows;
}

export function parseLedger(source: Source, input: unknown, format?: "csv" | "json"): Entry[] {
  if (typeof input !== "string" && !Array.isArray(input)) invalid("Provide CSV text or a JSON array.");
  if (Array.isArray(input) && input.length > MAX_ROWS) invalid("Maximum 5,000 rows per ledger.");
  let text: string;
  try {
    text = typeof input === "string" ? input : JSON.stringify(input);
  } catch {
    invalid("Invalid JSON ledger.");
  }
  if (Buffer.byteLength(text) > MAX_BYTES) invalid("Maximum 2 MiB per ledger.");
  text = text.replace(/^\uFEFF/, "");
  const first = text.trimStart()[0];
  if (format === "csv" || (!format && first !== "[" && first !== "{")) {
    if (typeof input !== "string") invalid("CSV must be text.");
    const [header, ...rows] = csvRows(text);
    if (!header) invalid("Missing CSV header.");
    const keys = columns(source, header, "Header");
    return rows.map((values, i) => entry(source, keys, values, i + 2));
  }
  const rows = typeof input === "string" ? parseJsonLedger(source, text) : input;
  if (!Array.isArray(rows)) invalid("Expected a JSON array of records.");
  return rows.map((record, index) => {
    const row = index + 1;
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      invalid(`Row ${row}: expected a JSON object.`);
    }
    const keys = columns(source, Object.keys(record), `Row ${row}`);
    return entry(source, keys, Object.values(record), row);
  });
}
