import assert from "node:assert/strict";
import test from "node:test";
import { reconcile, validateOptions } from "../dist/match.js";

const row = (id, amountCents, extra = {}) => ({ id, date: "2024-02-28", amountCents, ...extra });
const ledger = (bank = [], invoices = [], payouts = []) => ({ bank, invoices, payouts });
const kinds = matches => matches.map(m => m.kind).sort();
const vendor = "Bright Creek Plumbing";

test("options use integer cents and days and reject unsupported or unsafe values", () => {
  assert.deepEqual(validateOptions({}), { dateWindowDays: 5, toleranceCents: 100 });
  for (const bounds of [{ dateWindowDays: 0, toleranceCents: 0 }, { dateWindowDays: 90, toleranceCents: 10_000 }]) {
    assert.deepEqual(validateOptions(bounds), bounds);
  }
  for (const invalid of [
    { tolerance: 1 }, { toleranceCents: -1 }, { toleranceCents: 0.1 }, { toleranceCents: 10_001 },
    { dateWindowDays: 91 }, { dateWindowDays: "1" }, { dateWindowDays: NaN }, { dateWindowDays: -1 },
  ]) assert.throws(() => reconcile(ledger(), invalid));
});

test("same-day document references win over earlier fuzzy candidates", () => {
  const matches = reconcile(ledger(
    [row("b1", 10_000, { vendor }), row("b2", 10_000, { description: "ACH credit INV-1204" })],
    [row("INV-1204", 10_000, { vendor })],
  ));
  assert.deepEqual(kinds(matches), ["exact", "unmatched"]);
  const exact = matches.find(m => m.kind === "exact");
  assert.equal(exact.bank[0].id, "b2");
  assert.equal(exact.severity, "low");
  assert.equal(exact.differenceCents, 0);
});

test("a reference does not match a prefix of a different document number", () => {
  const matches = reconcile(ledger(
    [row("b", 1200, { description: "ACH credit INV-5027" })], [row("INV-502", 1200)],
  ));
  assert.deepEqual(kinds(matches), ["unmatched", "unmatched"]);
});

test("a normalized vendor supports a fuzzy match at both inclusive limits, including leap day", () => {
  const records = ledger(
    [row("b", 31_045, { vendor: "BRIGHT-CREEK PLUMBING", date: "2024-03-01" })],
    [row("i", 31_000, { vendor })],
  );
  const options = { dateWindowDays: 2, toleranceCents: 45 };
  const matches = reconcile(records, options);
  assert.deepEqual(kinds(matches), ["fuzzy"]);
  assert.equal(matches[0].differenceCents, 45);
  for (const stricter of [{ dateWindowDays: 1 }, { toleranceCents: 44 }]) {
    assert.deepEqual(kinds(reconcile(records, { ...options, ...stricter })), ["unmatched", "unmatched"]);
  }
});

test("a payout deducts the fee once even when the tolerance is zero", () => {
  const matches = reconcile(ledger(
    [row("b", 19_310, { ref: "PO-412" })], [], [row("PO-412", 20_000, { feeCents: 690 })],
  ), { toleranceCents: 0 });
  assert.deepEqual(kinds(matches), ["fuzzy"]);
  assert.equal(matches[0].expectedCents, 19_310);
  assert.equal(matches[0].differenceCents, 0);
  assert.equal(matches[0].payouts[0].amountCents, 20_000);
});

test("amount alone, contradictory references and opposite signs are insufficient", () => {
  const b = row("b", 40, { vendor, ref: "INV-512" });
  for (const pair of [
    [row("b", 40), row("i", 40)],
    [b, row("i", 40, { vendor, ref: "INV-513" })],
    [b, row("INV-512", -40, { vendor })],
  ]) assert.deepEqual(kinds(reconcile(ledger([pair[0]], [pair[1]]))), ["unmatched", "unmatched"]);
});

test("equally likely documents are left for review", () => {
  const matches = reconcile(ledger(
    [row("b", 30_000, { vendor })],
    [row("i1", 30_000, { vendor, ref: "INV-201" }), row("i2", 30_000, { vendor, ref: "INV-202" })],
  ));
  assert.deepEqual(kinds(matches), ["unmatched", "unmatched", "unmatched"]);
});

test("one outgoing payment covers a subset of three bills from the same supplier", () => {
  const invoices = [10_001, 7500, 2499, 3500].map((cents, i) => row(`INV-${i + 101}`, -cents, { vendor }));
  const matches = reconcile(ledger([row("b", -20_000, { vendor })], invoices));
  assert.deepEqual(kinds(matches), ["split", "unmatched"]);
  const split = matches.find(m => m.kind === "split");
  assert.deepEqual(split.invoices.map(i => i.id).sort(), ["INV-101", "INV-102", "INV-103"]);
  assert.equal(split.bankCents, -20_000);
  assert.equal(split.differenceCents, 0);
});

test("partial payments settle one invoice, even for equal installments with distinct IDs", () => {
  for (const parts of [[7500, 2500], [5000, 5000]]) {
    const bank = parts.map((cents, i) => row(`b${i}`, cents, { ref: "INV-411" }));
    const matches = reconcile(ledger(bank, [row("INV-411", 10_000)]));
    assert.deepEqual(kinds(matches), ["split"]);
    assert.equal(matches[0].differenceCents, 0);
    assert.equal(matches[0].bank.length, 2);
  }
});

test("sums without supporting evidence, outside the date window or off by a cent never split", () => {
  for (const last of [row("i2", 4000), row("i2", 4000, { vendor, date: "2024-03-05" }), row("i2", 4001, { vendor })]) {
    const matches = reconcile(ledger([row("b", 10_000, { vendor })], [row("i1", 6000, { vendor }), last]));
    assert.deepEqual(kinds(matches), ["unmatched", "unmatched", "unmatched"]);
  }
});

test("duplicate bank rows cannot consume the same invoice twice", () => {
  const first = row("b1", 12_900, { ref: "INV-215" });
  for (const other of [{ ...first }, { ...first, id: "b2", date: "2024-02-29" }]) {
    const matches = reconcile(ledger([first, other], [row("INV-215", 12_900)]));
    assert.deepEqual(kinds(matches), ["duplicate", "exact"]);
    const duplicate = matches.find(m => m.kind === "duplicate");
    assert.equal(duplicate.duplicateOf, first.id);
    assert.equal(duplicate.invoices.length, 0);
    assert.equal(duplicate.severity, "high");
    assert.ok(duplicate.score > matches.find(m => m.kind === "exact").score);
  }
});

test("repeat bills with a shared supplier invoice number are flagged", () => {
  const invoice = row("i1", -62_500, { ref: "INV-201", vendor });
  const matches = reconcile(ledger([], [invoice, { ...invoice, id: "i2" }]));
  assert.deepEqual(kinds(matches), ["duplicate", "unmatched"]);
  assert.equal(matches.find(m => m.kind === "duplicate").duplicateOf, invoice.id);
});

test("identical duplicate rows remain separately reviewable", () => {
  const transaction = row("same", 7500, { ref: "INV-980" });
  const matches = reconcile(ledger(
    [transaction, { ...transaction }, { ...transaction }], [row("INV-980", 7500)],
  ));
  assert.deepEqual(kinds(matches), ["duplicate", "duplicate", "exact"]);
  assert.equal(new Set(matches.map(m => m.id)).size, 3);
  for (const m of matches) assert.match(m.id, /^[0-9a-f]{24}$/);
});

test("distinct references keep same-vendor, same-amount sales separate", () => {
  const invoices = ["INV-211", "INV-212"].map(ref => row(ref, 5000, { vendor, ref }));
  const bank = invoices.map(i => ({ ...i, id: "bank-" + i.id })).reverse();
  const matches = reconcile(ledger(bank, invoices));
  assert.deepEqual(kinds(matches), ["exact", "exact"]);
  for (const m of matches) assert.equal(m.invoices[0].id, m.bank[0].ref);
});

test("only unexplained outflows are flagged as missing receipts", () => {
  const matches = reconcile(ledger([row("d", -37_000), row("c", 37_000)], [row("i", -28_000)]));
  assert.deepEqual(kinds(matches), ["missing-receipt", "unmatched", "unmatched"]);
  assert.equal(matches.find(m => m.kind === "missing-receipt").bank[0].id, "d");
});

test("reconciliation is repeatable, preserves every entry exactly once and keeps stable IDs on reorder", () => {
  assert.deepEqual(reconcile(ledger()), []);
  const records = ledger(
    [row("b1", 1000), row("b2", -1150), row("b3", 1200, { ref: "INV-812" }), row("b4", 4100, { vendor })],
    [row("INV-812", 1200), row("i2", 3000, { vendor }), row("i3", 1100, { vendor })],
    [row("p1", 2000, { feeCents: 50 })],
  );
  const original = structuredClone(records);
  const matches = reconcile(records);
  assert.deepEqual(records, original);
  assert.deepEqual(reconcile(original), matches);
  const ids = matches.map(m => m.id);
  assert.equal(new Set(ids).size, matches.length);
  for (const [source, rows] of Object.entries(records)) {
    const sort = entries => entries.toSorted((a, b) => a.id.localeCompare(b.id));
    assert.deepEqual(sort(matches.flatMap(m => m[source])), sort(rows));
    rows.reverse();
  }
  assert.deepEqual(reconcile(records).map(m => m.id).sort(), ids.sort());
  for (const m of matches) {
    assert.ok(Number.isInteger(m.score) && m.score >= 0 && m.score <= 100);
    assert.ok(["low", "medium", "high"].includes(m.severity));
    assert.ok(m.reason.trim());
    assert.equal(m.differenceCents, m.bankCents - m.expectedCents);
  }
});

test("a conflicting reference takes priority over memo text, numeric suffixes and vendor similarity", () => {
  for (const [bank, id] of [
    [{ ref: "INV-513", description: "invoice 512", vendor }, "INV-512"],
    [{ ref: "INV-513", vendor }, "513"],
    [{ description: "ACH deposit $513.00" }, "513"],
  ]) {
    const match = reconcile(ledger([row("b", 51300, bank)], [row(id, 51300, { vendor })]));
    assert.deepEqual(kinds(match), ["unmatched", "unmatched"]);
  }
});

test("different referenced document IDs distinguish sales even without an extra reference column", () => {
  const invoices = ["INV-210", "INV-211"].map(id => row(id, 4000, { vendor }));
  const bank = invoices.map(i => row("bank-" + i.id, i.amountCents, { vendor, ref: i.id }));
  assert.deepEqual(kinds(reconcile(ledger(bank, invoices))), ["exact", "exact"]);
});

test("a near amount never resolves an existing tie for a fully balanced payment", () => {
  const invoices = [5000, 5000, 4999].map((amount, i) => row("i" + i, amount, { ref: "R-" + i, vendor }));
  const matches = reconcile(ledger([row("bank", 5000, { vendor })], invoices));
  assert.deepEqual(kinds(matches), Array(4).fill("unmatched"));
});

test("a shared installment leaves both competing exact splits for review", () => {
  const invoices = [4000, 6000, 8500].map((amount, i) => row("i" + i, amount, { vendor }));
  const bank = [row("b1", 10000, { vendor }), row("b2", 12500, { vendor })];
  const matches = reconcile(ledger(bank, invoices));
  assert.deepEqual(kinds(matches), Array(5).fill("unmatched"));
  assert.deepEqual(matches, reconcile(ledger(bank.reverse(), invoices.reverse())));
});

test("broad ledgers retain direct references and conservative typo matching", () => {
  const invoices = Array.from({ length: 300 }, (_, i) => row("INV-" + i, 1000, { vendor }));
  invoices.push(row("special", 30000, { vendor: "Chesapeake Orchard" }));
  const bank = [row("a", 1000, { ref: "INV-299" }), row("b", 30020, { vendor: "Chesapeak Orchard" })];
  const matched = reconcile(ledger(bank, invoices)).filter(m => m.bank.length);
  assert.deepEqual(kinds(matched), ["exact", "fuzzy"]);
  assert.deepEqual(matched.map(m => m.invoices[0].id), ["INV-299", "special"]);
});

test("competing subsets cannot be overridden by a weaker amount tolerance match", () => {
  const invoices = [6000, 4000, 3000, 7000, 9999].map((amount, i) => row("i" + i, amount, { vendor }));
  const matches = reconcile(ledger([row("bank", 10000, { vendor })], invoices));
  assert.deepEqual(kinds(matches), Array(6).fill("unmatched"));
});

test("explicit invoice numbers in bank memos can distinguish equal same-day payments", () => {
  const invoices = ["INV-210", "INV-211"].map(id => row(id, 4000, { vendor }));
  const bank = invoices.map(i => row("bank-" + i.id, i.amountCents, { vendor, description: "ACH " + i.id }));
  assert.deepEqual(kinds(reconcile(ledger(bank, invoices))), ["exact", "exact"]);
});
