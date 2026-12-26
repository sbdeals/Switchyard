import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { IngestError, parseLedger } from "../dist/ingest.js";
import { reconcile } from "../dist/match.js";

const date = "2024-02-29";
const row = { id: "001", date, amount: "1.01" };

test("the sample month imports all three ledgers and covers each reconciliation outcome", async () => {
  const sample = filename => readFile(new URL(`../examples/${filename}`, import.meta.url), "utf8");
  const bank = parseLedger("bank", await sample("bank.csv"));
  const invoices = parseLedger("invoices", await sample("invoices.csv"));
  const payouts = parseLedger("payouts", await sample("payouts.json"));
  assert.deepEqual([bank.length, invoices.length, payouts.length], [11, 9, 2]);
  const matches = reconcile({ bank, invoices, payouts });
  const byBank = new Map(matches.flatMap(match => match.bank.map(entry => [entry.id, match])));
  assert.equal(byBank.get("TX-001").kind, "exact");
  assert.equal(byBank.get("TX-003").kind, "fuzzy");
  assert.equal(byBank.get("TX-003").payouts[0].feeCents, 1450);
  assert.equal(byBank.get("TX-003").differenceCents, 0);
  assert.equal(byBank.get("TX-004").kind, "split");
  assert.equal(byBank.get("TX-004").invoices.length, 2);
  assert.equal(byBank.get("TX-005").kind, "split");
  assert.equal(byBank.get("TX-005"), byBank.get("TX-006"));
  assert.equal(byBank.get("TX-008").kind, "duplicate");
  assert.equal(byBank.get("TX-009").kind, "missing-receipt");
  assert.equal(byBank.get("TX-010").differenceCents, -50);
  assert.equal(byBank.get("TX-011").kind, "unmatched");
});

test("bank CSV handles BOM, CRLF, quoted separators, doubled quotes and multiline descriptions", () => {
  const text = '\uFEFFTransaction ID,DATE,Amount,Payee,Memo,invoice_id,account\r\n' +
    ' 001 ,2024-02-29,"-1,290.09","Café, Inc.","1 ""bag""\r\nwith shipping",INV-3,123456789\r\n' +
    '\r\n002,2024-03-01,+0.1,,,,';
  assert.deepEqual(parseLedger("bank", text), [
    { id: "001", date, amountCents: -129009, vendor: "Café, Inc.",
      description: '1 "bag"\r\nwith shipping', ref: "INV-3" },
    { id: "002", date: "2024-03-01", amountCents: 10 },
  ]);
});

test("invoice arrays and JSON text share decimal, integer cents and reference semantics", () => {
  const records = [
    { invoiceNumber: 42, date, amount: 0.29, merchant: "Acme", order_id: "PO-1" },
    { invoice_id: "9007199254740993", date, amount_cents: "-12", reference: null },
  ];
  const expected = [
    { id: "42", date, amountCents: 29, vendor: "Acme", ref: "PO-1" },
    { id: "9007199254740993", date, amountCents: -12 },
  ];
  assert.deepEqual(parseLedger("invoices", records), expected);
  assert.deepEqual(parseLedger("invoices", "\uFEFF  " + JSON.stringify(records)), expected);
  assert.deepEqual(parseLedger("invoices", "Invoice ID,date,amount\rB1,2024-02-29,-2", "csv"),
    [{ id: "B1", date, amountCents: -200 }]);
});

test("payout/order CSV and JSON keep gross amounts and fees separate", () => {
  const csv = "Order-ID,date,amount,fee,invoice ref\nA,2024-02-29,49.90,2.05,INV-21";
  const json = [{ payoutId: "A", date, amountCents: 4990, feeCents: 205, invoiceNumber: "INV-21" }];
  const expected = [{ id: "A", date, amountCents: 4990, feeCents: 205, ref: "INV-21" }];
  assert.deepEqual(parseLedger("payouts", csv), expected);
  assert.deepEqual(parseLedger("payouts", JSON.stringify(json), "json"), expected);
  assert.equal(parseLedger("payouts", [{ ...row, fee: 0 }])[0].feeCents, 0);
  for (const fee of [-1, 1.01, 1.02, "0.001"]) {
    assert.throws(() => parseLedger("payouts", [{ ...row, fee }]), IngestError);
  }
  assert.throws(() => parseLedger("bank", [{ ...row, fee: 1 }]), IngestError);
  assert.throws(() => parseLedger("payouts", [{ ...row, fee: 1, feeCents: 100 }]), IngestError);
});

test("retains duplicate rows for review and strips unknown or prototype-like properties", () => {
  const text = '[{"id":"a","date":"2024-02-29","amount":1,"__proto__":"x","constructor":"y"}]';
  assert.deepEqual(parseLedger("bank", text), [{ id: "a", date, amountCents: 100 }]);
  const records = parseLedger("bank", [row, row]);
  assert.equal(records.length, 2);
  assert.deepEqual(records[0], records[1]);
  assert.notEqual(records[0], records[1]);
});

test("rejects malformed CSV records, uneven widths and ambiguous columns", () => {
  for (const csv of [
    "", "id,date", "id,date,amount,", "id,date,amount,Amount_Cents",
    "id,date,amount,transactionId", "id,date,amount,vendor,MERCHANT",
    ...['"bad,2024-02-29,1', '"a"b,2024-02-29,1', 'a"b,2024-02-29,1',
      "a,2024-02-29", "a,2024-02-29,1,extra"].map(line => "id,date,amount\n" + line),
  ]) {
    assert.throws(() => parseLedger("bank", csv), IngestError);
  }
});

test("malformed JSON, data types and invalid calendar dates fail the entire import without leaking rows", () => {
  const sensitive = "private@example.com";
  for (const input of [
    `[{"id":"${sensitive}",}]`, JSON.stringify(row), null, {}, [true], [null], [[row]],
    [row, { ...row, id: Number.MAX_SAFE_INTEGER + 1 }], [{ ...row, id: " " }],
    [{ ...row, vendor: { name: sensitive } }], [{ ...row, memo: "\0" }],
    [{ ...row, amountCents: 101 }], [{ ...row, reference: true }], [{ ...row, date: "2025-02-29" }],
    [{ ...row, date: "2024-04-31" }], [{ ...row, date: "2024-02-29T00:00:00Z" }],
    [row, { ...row, id: sensitive, amount: "bad" }],
  ]) {
    assert.throws(() => parseLedger("bank", input, "json"),
      error => error instanceof IngestError && !error.message.includes(sensitive));
  }
});

test("rejects ambiguous money, excess precision, zero, nonfinite and out-of-range amounts", () => {
  for (const amount of ["1,00.20", "2e3", "1.234", "-0.00", 0, null, "$1", NaN, Infinity, "1000000000.01"]) {
    assert.throws(() => parseLedger("bank", [{ ...row, amount }]), IngestError);
  }
  assert.throws(() => parseLedger("invoices", [{ id: "1", date, amountCents: 1.5 }]), IngestError);
  assert.equal(parseLedger("bank", [{ ...row, amount: "-1,000,000,000.00" }])[0].amountCents, -100_000_000_000);
});

test("enforces per-source row, byte, column and field limits", () => {
  assert.equal(parseLedger("bank", Array(5000).fill(row)).length, 5000);
  assert.throws(() => parseLedger("bank", Array(5001).fill(row)), IngestError);
  assert.throws(() => parseLedger("bank", "id,date,amount\n" + "a,2024-02-29,1\n".repeat(5001)), IngestError);
  assert.throws(() => parseLedger("bank", "id,date,amount" + ",x".repeat(62)), /columns/i);
  assert.throws(() => parseLedger("bank", "é".repeat(1024 * 1024 + 1)), /MiB/);
  assert.throws(() => parseLedger("bank", [{ ...row, memo: "x".repeat(513) }]), IngestError);
  assert.throws(() => parseLedger("bank", 'id,date,amount,memo\na,2024-02-29,1,"' + "x".repeat(513) + '"'), IngestError);
});

test("JSON property collisions and excess precision cannot silently change posted cents", () => {
  const base = `"id":"A","date":"${date}"`;
  for (const values of [
    '"amount":1,"amount":2', '"amount":1,"amou\\u006et":2', '"amount":1.0000000000000000001',
    '"amountCents":10.0000000000000001', '"amount":10,"fee":0.99999999999999999999',
    '"amount":1,"ref":9007199254740993', '"amount":1,"ref":1e309',
  ]) {
    assert.throws(() => parseLedger("payouts", `[{${base},${values}}]`), IngestError);
  }
  const valid = { ...row, description: 'open 12:00, "memo": "balance" \\', amount: 0.29 };
  assert.deepEqual(parseLedger("payouts", JSON.stringify([valid])), parseLedger("payouts", [valid]));
});

test("column limits include JSON keys and bank rows may reference payout IDs", () => {
  for (const extra of [{ ["x".repeat(513)]: 1 }, { "x\0": 1 }, { ref: Number.MAX_SAFE_INTEGER + 1 }]) {
    assert.throws(() => parseLedger("bank", [{ ...row, ...extra }]), IngestError);
  }
  const text = `transaction_id,date,amount,payout_id\nB1,${date},1.00,P1`;
  assert.deepEqual(parseLedger("bank", text), [{ id: "B1", date, amountCents: 100, ref: "P1" }]);
});
