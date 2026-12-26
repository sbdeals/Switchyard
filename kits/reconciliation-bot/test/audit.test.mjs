import assert from "node:assert/strict";
import test from "node:test";
import { auditCsv, auditJson } from "../dist/audit.js";
import { reconcile } from "../dist/match.js";

function report(value) {
  const bank = [{
    id: value, date: "2026-10-23", vendor: value, description: value, ref: value,
    amountCents: -5400, raw: "do-not-export",
  }];
  const matches = reconcile({ bank, invoices: [], payouts: [] });
  const history = [{
    id: matches[0].id, action: "resolve", at: "2026-10-24T12:00:00Z",
    revision: 2, batch: 1, note: value, raw: "do-not-export",
  }];
  return { revision: 2, batch: 1, matches, history };
}

test("CSV neutralizes formula prefixes after Unicode normalization in IDs, descriptions and notes", () => {
  for (const prefix of ["=", "+", "-", "@", "＝", "＠", "＋", "－", "\n=", "\t+", " ​@", "\ufeff=", "\u00a0-"]) {
    const value = prefix + 'SUM("a,b")';
    const csv = auditCsv(report(value));
    const escaped = value.normalize("NFKC").replace(/[\u200b\ufeff]/g, "").replaceAll('"', '""');
    assert.equal(csv.split('"\'' + escaped + '"').length - 1, 5, prefix);
    assert.doesNotMatch(csv, /do-not-export/);
  }
});

test("reports retain joinable decision IDs and quote multiline text while masking sensitive information", () => {
  const input = report('Owner, "Jo"\r\nowner@example.org 212-555-5555');
  const csv = auditCsv(input);
  const json = auditJson(input);
  for (const format of [csv, json]) {
    assert.doesNotMatch(format, /owner@example|212-555|do-not-export/);
    assert.equal(format.split(input.matches[0].id).length - 1, 2);
  }
  assert.ok(csv.includes('"Owner, ""Jo""\r\n[email] [number]"'));
  assert.equal(JSON.parse(json).history[0].note, 'Owner, "Jo"\r\n[email] [number]');
  assert.match(input.history[0].note, /owner@example/);
});

test("signed integer amounts stay numeric while negative-looking ledger strings stay protected", () => {
  const input = report("-5400");
  const [, match, event] = auditCsv(input).split("\r\n");
  assert.ok(match.includes(',"\'-5400","","",-5400,0,-5400,'));
  assert.ok(event.includes(',"\'-5400",'));
  const parsed = JSON.parse(auditJson(input));
  assert.equal(parsed.matches[0].bankCents, -5400);
  assert.equal(parsed.matches[0].bank[0].id, "-5400");
  assert.equal(parsed.history[0].note, "-5400");
});

test("invisible characters cannot obscure a formula or a grouped card number in exported text", () => {
  const input = report("\ufe0f=SUM(1) card 4111‑1111‑1111‑1111");
  const csv = auditCsv(input);
  assert.ok(csv.includes('"\'=SUM(1) card [number]"'));
  assert.equal(JSON.parse(auditJson(input)).history[0].note, "=SUM(1) card [number]");
});
