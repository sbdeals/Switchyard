export type Source = "bank" | "invoices" | "payouts";

/** One currency per reconciliation. Positive amounts are inflows, negative are outflows. */
export interface Entry {
  id: string;
  date: string; // YYYY-MM-DD
  amountCents: number;
  vendor?: string;
  description?: string;
  ref?: string;
  feeCents?: number; // Nonnegative fee deducted from a gross payout
}

export type Ledger = Record<Source, Entry[]>;

export interface MatchOptions {
  dateWindowDays?: number; // 0–90, default 5
  toleranceCents?: number; // 0–10000, default 100
}

export type MatchKind =
  | "exact"
  | "fuzzy"
  | "split"
  | "duplicate"
  | "missing-receipt"
  | "unmatched";

export interface Match {
  id: string;
  kind: MatchKind;
  severity: "low" | "medium" | "high";
  score: number; // Risk, 0–100
  bank: Entry[];
  invoices: Entry[];
  payouts: Entry[];
  bankCents: number;
  expectedCents: number; // Net of fees
  differenceCents: number; // Bank minus expected
  reason: string;
  duplicateOf?: string; // Earlier source entry ID
}
