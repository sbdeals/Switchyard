import { redactPII } from "./privacy.js";
import type { Entry, Match } from "./types.js";

export type Status = "pending" | "approved" | "resolved" | "ignored";

export interface AuditEvent {
  id: string;
  action: "approve" | "resolve" | "ignore" | "reopen";
  note: string;
  at: string;
  revision: number;
  batch: number;
}

export interface AuditReport {
  matches: (Match & { status?: Status })[];
  history: AuditEvent[];
  revision: number;
  batch: number;
}

// Select exportable fields explicitly. Neither raw uploads nor extra properties
// attached to domain objects belong in either audit format.
function cleanEntry(entry: Entry): Entry {
  return {
    id: redactPII(entry.id),
    date: entry.date,
    amountCents: entry.amountCents,
    feeCents: entry.feeCents,
    vendor: entry.vendor && redactPII(entry.vendor),
    description: entry.description && redactPII(entry.description),
    ref: entry.ref && redactPII(entry.ref),
  };
}

// Generated match IDs are opaque, not account numbers. Keep them intact so
// operators can join a row to its decisions, including after a new import.
function matchId(id: string): string {
  return /^[a-f0-9]{24}$/.test(id) ? id : redactPII(id);
}

function cleanReport({ batch, revision, matches, history }: AuditReport): AuditReport {
  return {
    batch,
    revision,
    matches: matches.map(match => ({
      id: matchId(match.id),
      status: match.status ?? "pending",
      kind: match.kind,
      severity: match.severity,
      score: match.score,
      bank: match.bank.map(cleanEntry),
      invoices: match.invoices.map(cleanEntry),
      payouts: match.payouts.map(cleanEntry),
      bankCents: match.bankCents,
      expectedCents: match.expectedCents,
      differenceCents: match.differenceCents,
      reason: redactPII(match.reason),
      duplicateOf: match.duplicateOf && redactPII(match.duplicateOf),
    })),
    history: history.map(({ id, action, note, at, batch, revision }) => ({
      id: matchId(id), action, note: redactPII(note), at, batch, revision,
    })),
  };
}

export function auditJson(report: AuditReport): string {
  return JSON.stringify(cleanReport(report), null, 2);
}

const columns = [
  "record", "batch", "revision", "id", "status", "kind", "severity", "score",
  "bankIds", "invoiceIds", "payoutIds", "bankCents", "expectedCents", "differenceCents",
  "duplicateOf", "reason", "vendors", "references", "descriptions", "action", "note", "at",
] as const;

function csvCell(value: string | number = ""): string {
  // Only typed, validated integers are numeric cells. A leading minus sign
  // on an imported ID or a note must still be treated as untrusted text.
  if (Number.isSafeInteger(value)) return String(value);
  let text = String(value);
  // Quoting alone does not stop spreadsheet formulas. Protect against
  // whitespace, invisible format characters and full-width operators too.
  if (/^[\p{Z}\p{Cc}\p{Cf}]*[=+@\-\t\r\n＝＋＠－]/u.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

function row(fields: Partial<Record<typeof columns[number], string | number>>): string {
  return columns.map(key => csvCell(fields[key])).join(",");
}

function join(entries: Entry[], field: "id" | "vendor" | "ref" | "description"): string {
  return entries.map(entry => entry[field]).filter(Boolean).join(" | ");
}

export function auditCsv(report: AuditReport): string {
  const { matches, history, batch, revision } = cleanReport(report);
  const lines = [columns.map(csvCell).join(",")];
  for (const match of matches) {
    const entries = [...match.bank, ...match.invoices, ...match.payouts];
    lines.push(row({
      record: "match", batch, revision,
      id: match.id, status: match.status, kind: match.kind, severity: match.severity,
      score: match.score, bankIds: join(match.bank, "id"), invoiceIds: join(match.invoices, "id"),
      payoutIds: join(match.payouts, "id"), bankCents: match.bankCents,
      expectedCents: match.expectedCents, differenceCents: match.differenceCents,
      duplicateOf: match.duplicateOf, reason: match.reason, vendors: join(entries, "vendor"),
      references: join(entries, "ref"), descriptions: join(entries, "description"),
    }));
  }
  for (const event of history) lines.push(row({ record: "event", ...event }));
  return lines.join("\r\n") + "\r\n";
}
