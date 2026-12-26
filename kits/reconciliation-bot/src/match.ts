import { createHash } from "node:crypto";
import type { Entry, Ledger, Match, MatchKind, MatchOptions, Source } from "./types.js";

export function validateOptions(options: MatchOptions = {}): Required<MatchOptions> {
  if (!options || typeof options !== "object" || Array.isArray(options) ||
      Object.keys(options).some(key => key !== "dateWindowDays" && key !== "toleranceCents")) {
    throw new RangeError("Only dateWindowDays and toleranceCents are supported.");
  }
  const { dateWindowDays = 5, toleranceCents = 100 } = options;
  if (!Number.isInteger(dateWindowDays) || dateWindowDays < 0 || dateWindowDays > 90) {
    throw new RangeError("Date window must be a whole number of days from 0 to 90.");
  }
  if (!Number.isInteger(toleranceCents) || toleranceCents < 0 || toleranceCents > 10_000) {
    throw new RangeError("Tolerance must be a whole number of cents from 0 to 10,000.");
  }
  return { dateWindowDays, toleranceCents };
}

interface Row {
  entry: Entry;
  source: Source;
  key: string;
  day: number;
  net: number;
  ref: string;
  refs: Set<string>;
  terms: string[];
  name: string;
  bigrams?: Map<string, number>;
  duplicate?: Row;
}

const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 24);
const tokenize = (value = "") => value.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "")
  .match(/[\p{L}\p{N}]+/gu) ?? [];
const reference = (value = "") => tokenize(value).join("").replace(/^invoice(?=\d)/, "inv");
const noise = new Set(["llc", "ltd", "inc", "co", "corp", "ach", "pos", "transfer", "payment", "invoice", "inv", "payout"]);

// Explicit references take precedence over memo text. Never treat the
// numeric suffix of a different reference or a dollar amount as a match.
function bankRefs(entry: Entry) {
  if (entry.ref) return new Set(entry.ref.split(/[;,]/).map(reference));
  const refs = new Set<string>();
  const tokens = tokenize(entry.description);
  for (const [i, token] of tokens.entries()) {
    if (/\d/.test(token) && /\p{L}/u.test(token)) refs.add(reference(token));
    if (/^\d/.test(token) && i && /^\p{L}+$/u.test(tokens[i - 1])) {
      const label = tokens[i - 1];
      refs.add(reference(label + token));
      if (/^(ref|reference|invoice|order)$/.test(label)) refs.add(token);
    }
  }
  return refs;
}

function sharesReference(bank: Row, doc: Row) {
  for (const ref of doc.refs) if (bank.refs.has(ref)) return true;
  return false;
}

function prepare(entries: Entry[], source: Source): Row[] {
  const copies = new Map<string, number>();
  const rows = entries.map(entry => {
    const { id, date, amountCents, feeCents = 0, vendor, description, ref } = entry;
    const fingerprint = hash([source, id, date, amountCents, feeCents, vendor, description, ref]);
    const copy = copies.get(fingerprint) ?? 0;
    copies.set(fingerprint, copy + 1);
    const refs = source === "bank" ? bankRefs(entry) : new Set([reference(id), reference(ref)]);
    refs.delete("");
    const terms = tokenize(vendor || description).filter(word => !noise.has(word) && !/^\d+$/.test(word));
    return {
      entry, source, key: fingerprint + "-" + copy, day: Date.parse(date) / 86_400_000,
      net: amountCents - feeCents, ref: reference(ref), refs, terms, name: terms.join(""),
    };
  });
  return rows.sort((a, b) => a.day - b.day || compare(a.entry.id, b.entry.id) || compare(a.key, b.key));
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Repeated source IDs and double-billed invoice references are held out.
// Near duplicates can still be distinct installments with an exact combined total.
function uniqueRows(rows: Row[], duplicates: Row[]) {
  const seen = new Map<string, Row>();
  return rows.filter(row => {
    const { entry, ref, source, name } = row;
    const identity = ["id:" + entry.id];
    if (source === "invoices" && ref) identity.push(JSON.stringify([ref, reference(entry.vendor)]));
    for (const key of identity) {
      const earlier = seen.get(key);
      if (earlier) {
        row.duplicate = earlier;
        duplicates.push(row);
        return false;
      }
    }
    for (const key of identity) seen.set(key, row);
    const evidence = ref || (source === "bank" && row.refs.size === 1 ? [...row.refs][0] : "");
    if (evidence || name) {
      const key = JSON.stringify([entry.amountCents, evidence, evidence ? reference(entry.vendor) : name]);
      const earlier = seen.get(key);
      if (earlier && row.day - earlier.day <= 1) row.duplicate = earlier;
      else seen.set(key, row);
    }
    return true;
  });
}

function bigrams(row: Row) {
  if (row.bigrams) return row.bigrams;
  const pairs = new Map<string, number>();
  for (let i = 1; i < row.name.length; i++) {
    const pair = row.name.slice(i - 1, i + 1);
    pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
  }
  row.bigrams = pairs;
  return pairs;
}

// Names may be misspelled, or embedded in a long bank memo. Compare adjacent
// character pairs as well as whole-word containment, after removing bank boilerplate.
function similar(a: Row, b: Row) {
  if (!a.name || !b.name) return false;
  if (a.name === b.name) return true;
  const [short, long] = a.name.length <= b.name.length ? [a, b] : [b, a];
  if (short.name.length >= 3 && short.terms.length <= 16 &&
      short.terms.every(word => long.terms.includes(word))) return true;
  if (long.name.length > 128 || short.name.length < 5 || short.name.length < long.name.length * 0.7) return false;
  const pairs = bigrams(long);
  let hits = 0;
  for (const [pair, count] of bigrams(short)) hits += Math.min(count, pairs.get(pair) ?? 0);
  return 2 * hits >= 0.75 * (short.name.length + long.name.length - 2);
}

function keys(row: Row) {
  return ["a:" + row.net, "n:" + row.name, ...row.terms.slice(0, 8).map(word => "w:" + word)];
}

// Common amounts and merchant names can appear thousands of times. Skip broad
// keys, while still looking up those rows by more specific references.
function candidates(documents: Row[], tolerance: number) {
  const maxCandidates = 128;
  const index = new Map<string, Row[]>();
  for (const row of documents) {
    for (const key of new Set([...keys(row), ...Array.from(row.refs, ref => "r:" + ref)])) {
      const bucket = index.get(key) ?? [];
      bucket.push(row);
      index.set(key, bucket);
    }
  }
  const sorted = documents.slice().sort((a, b) => a.net - b.net);
  function lowerBound(cents: number) {
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (sorted[mid].net < cents) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  return (bank: Row) => {
    const referenced = new Set<Row>();
    for (const ref of bank.refs) {
      const bucket = index.get("r:" + ref);
      if (bucket && bucket.length <= maxCandidates) for (const row of bucket) referenced.add(row);
      if (referenced.size > maxCandidates) return new Set<Row>();
    }
    if (bank.ref || !bank.name) return referenced;
    const result = new Set(referenced);
    for (const key of keys(bank)) {
      const bucket = index.get(key);
      if (bucket && bucket.length <= maxCandidates) for (const row of bucket) result.add(row);
      if (result.size > maxCandidates) return referenced;
    }
    const begin = lowerBound(bank.net - tolerance);
    const end = lowerBound(bank.net + tolerance + 1);
    if (end - begin <= maxCandidates) for (let i = begin; i < end; i++) result.add(sorted[i]);
    return result.size > maxCandidates ? referenced : result;
  };
}

interface Pair {
  bank: Row;
  doc: Row;
  sharedRef: boolean;
  days: number;
  delta: number;
}

function rank(a: Pair, b: Pair) {
  return Number(b.sharedRef) - Number(a.sharedRef) || a.delta - b.delta || a.days - b.days;
}

// Search subsets only in small related groups. A complete remittance can
// cover more invoices. Never break a tie between alternative exact sums.
function split(total: Row, parts: Row[]) {
  const target = Math.abs(total.net);
  const sum = parts.reduce((n, row) => n + Math.abs(row.net), 0);
  if (parts.length < 2 || sum < target) return;
  if (sum === target) return parts;
  if (parts.length > 16) return;
  const chosen: Row[] = [];
  const solutions: Row[][] = [];
  function search(start: number, remaining: number) {
    if (remaining === 0) {
      solutions.push(chosen.slice());
      return;
    }
    if (chosen.length === 4) return;
    for (let i = start; i < parts.length && solutions.length < 2; i++) {
      const value = Math.abs(parts[i].net);
      if (value > remaining) continue;
      chosen.push(parts[i]);
      search(i + 1, remaining - value);
      chosen.pop();
    }
  }
  search(0, target);
  if (solutions.length > 1) return null; // Competing exact sums block a lower-ranked fuzzy proposal.
  return solutions[0];
}

const risks: Record<MatchKind, number> = {
  exact: 0, fuzzy: 35, split: 25, duplicate: 95, "missing-receipt": 80, unmatched: 65,
};

function report(kind: MatchKind, rows: Row[], reason: string): Match {
  const score = risks[kind];
  const bank: Entry[] = [], invoices: Entry[] = [], payouts: Entry[] = [];
  const groups = { bank, invoices, payouts };
  let bankCents = 0, expectedCents = 0;
  for (const row of rows) {
    groups[row.source].push(row.entry);
    if (row.source === "bank") bankCents += row.net;
    else expectedCents += row.net;
  }
  return {
    id: hash([kind, rows.map(row => row.key).sort()]), kind, score, reason,
    severity: score >= 75 ? "high" : score >= 30 ? "medium" : "low",
    ...groups, bankCents, expectedCents, differenceCents: bankCents - expectedCents,
    ...(kind === "duplicate" && { duplicateOf: rows[0].duplicate?.entry.id }),
  };
}

/** Every input row appears once, including repeats and unresolved candidates. */
export function reconcile(ledger: Ledger, options?: MatchOptions): Match[] {
  const { dateWindowDays, toleranceCents } = validateOptions(options);
  const duplicates: Row[] = [];
  const bankRows = uniqueRows(prepare(ledger.bank, "bank"), duplicates);
  const documents = [...uniqueRows(prepare(ledger.invoices, "invoices"), duplicates),
    ...uniqueRows(prepare(ledger.payouts, "payouts"), duplicates)];
  const find = candidates(documents, toleranceCents);
  const pairs: Pair[] = [];
  const groups = new Map<Row, Row[]>();
  for (const bank of bankRows) {
    for (const doc of find(bank)) {
      const days = Math.abs(bank.day - doc.day);
      if (days > dateWindowDays || Math.sign(bank.net) !== Math.sign(doc.net)) continue;
      const sharedRef = sharesReference(bank, doc);
      if (!sharedRef && !similar(bank, doc)) continue;
      const delta = Math.abs(bank.net - doc.net);
      // The bank can distinguish bills from one vendor with the same total
      // if each has its own referenced ID. Repeated IDs are already held out.
      const distinct = sharedRef && doc.duplicate && !sharesReference(bank, doc.duplicate);
      if (delta <= toleranceCents && !bank.duplicate && (!doc.duplicate || distinct)) {
        pairs.push({ bank, doc, sharedRef, days, delta });
      }
      if (doc.source === "invoices" && delta) {
        const [total, part] = Math.abs(bank.net) > Math.abs(doc.net) ? [bank, doc] : [doc, bank];
        const parts = groups.get(total) ?? [];
        parts.push(part);
        groups.set(total, parts);
      }
    }
  }

  const used = new Set<Row>();
  const disputed = new Set<Row>();
  const results: Match[] = [];
  const claim = (kind: MatchKind, rows: Row[], reason: string) => {
    results.push(report(kind, rows, reason));
    for (const row of rows) used.add(row);
  };

  // Match strongest pairs globally before allocating split payments. Defer
  // differences within tolerance until after all exact sums have been tried.
  pairs.sort(rank);
  function settle(balance: boolean) {
    const first = new Map<Row, Pair>();
    const ties = new Set<Row>();
    for (const pair of pairs) {
      if ((pair.delta === 0) !== balance || used.has(pair.bank) || used.has(pair.doc) ||
          disputed.has(pair.bank) || disputed.has(pair.doc)) continue;
      for (const key of [pair.bank, pair.doc]) {
        const prior = first.get(key);
        if (!prior) first.set(key, pair);
        else if (!rank(prior, pair)) ties.add(key);
      }
    }
    for (const pair of pairs) {
      const { bank, doc, days, delta, sharedRef } = pair;
      if (first.get(bank) !== pair || first.get(doc) !== pair || ties.has(bank) || ties.has(doc)) continue;
      if (sharedRef && !days && !delta && !doc.entry.feeCents) {
        claim("exact", [bank, doc], "Amount, date and reference agree.");
      } else {
        const evidence = sharedRef ? "Reference agrees" : "Merchant names or descriptions are similar";
        const fee = doc.entry.feeCents ? " after the payout fee" : "";
        const balance = delta ? "Amounts are within tolerance" : "Amounts agree";
        claim("fuzzy", [bank, doc], `${evidence}. Dates are ${days} day${days === 1 ? "" : "s"} apart. ${balance}${fee}.`);
      }
    }
  }
  settle(true);
  // A balanced tie must stay visible to the reviewer. A weaker near-amount
  // match or split must not silently break it.
  for (const { bank, doc, delta } of pairs) {
    if (!delta && !used.has(bank) && !used.has(doc)) {
      disputed.add(bank);
      disputed.add(doc);
    }
  }
  const splits: Row[][] = [];
  const tiedSums = new Set<Row>();
  const proposed = new Set<Row>();
  for (const [total, parts] of groups) {
    if (used.has(total) || disputed.has(total) || total.duplicate) continue;
    const available = parts.filter(row => !used.has(row) && !disputed.has(row));
    const subset = split(total, available);
    if (subset === null) {
      tiedSums.add(total);
      for (const row of available) tiedSums.add(row);
    }
    if (!subset || subset.some(row => row.duplicate && !subset.includes(row.duplicate))) continue;
    splits.push([total, ...subset]);
  }
  // Two otherwise unique sums can compete for a shared installment.
  // Consider them together so input order cannot decide the winner.
  for (const row of tiedSums) disputed.add(row);
  for (const rows of splits) {
    for (const row of rows) {
      if (proposed.has(row)) disputed.add(row);
      proposed.add(row);
    }
  }
  for (const rows of splits) {
    if (rows.some(row => disputed.has(row))) {
      for (const row of rows) disputed.add(row);
      continue;
    }
    claim("split", rows, rows[0].source === "bank"
      ? "A single payment covers these invoices in full."
      : "These partial payments add up to the invoice amount.");
  }
  settle(false);
  for (const row of [...bankRows, ...documents, ...duplicates]) {
    if (used.has(row)) continue;
    if (row.duplicate) claim("duplicate", [row], "Possible repeat of an earlier entry in this ledger.");
    else if (row.source === "bank" && row.net < 0) {
      claim("missing-receipt", [row], "No supporting invoice or receipt matched this withdrawal.");
    } else claim("unmatched", [row], "No unique counterpart matched within the selected limits.");
  }
  return results;
}
