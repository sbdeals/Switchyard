import * as http from "node:http";
import * as https from "node:https";
import type { Match } from "./types.js";
import { aiEndpoint, publicLookup, redactPII } from "./privacy.js";

export interface JournalLine {
  side: "Debit" | "Credit";
  account: string;
  amountCents: number;
}

export interface Explanation {
  source: "offline" | "ai";
  explanation: string;
  journal: JournalLine[];
}

function amount(cents: number): string {
  return (Math.abs(cents) / 100).toFixed(2);
}

function review(item: Match, settlement: number): string {
  const direction = settlement < 0 ? "withdrawal" : "deposit";
  const record = item.payouts.length ? "payout" : "invoice";
  switch (item.kind) {
    case "exact":
      return "The amount, date and reference agree. Check whether the settlement has already been recorded.";
    case "split":
      return item.bank.length > 1
        ? `${item.bank.length} bank payments together cover one invoice. Confirm each payment was applied only once.`
        : `One bank payment covers ${item.invoices.length} invoices. Verify the allocation against each invoice.`;
    case "fuzzy":
      return `This ${direction} looks related to the ${record}, but the match is approximate. Compare dates and references before approval.`;
    case "duplicate":
      return `Possible duplicate ${item.bank.length ? direction : record} of ${amount(settlement)}. Compare the original documents. Use this entry only if the transactions are distinct and settlement is confirmed.`;
    case "missing-receipt":
      return `No supporting record was found for this withdrawal of ${amount(settlement)}. Request the receipt before assigning an expense category.`;
    case "unmatched":
      return item.bank.length
        ? `This ${direction} of ${amount(settlement)} has no matching ledger record. Identify its source before classifying it.`
        : `No bank payment matches this ${record} of ${amount(settlement)} net. Check the next statement. Use this entry only after confirming settlement.`;
  }
}

/** Hypothetical settlement if verified and still unposted. Positive signed lines are debits. */
export function offlineExplanation(item: Match): Explanation {
  const hasLedger = item.invoices.length + item.payouts.length > 0;
  const settlement = item.bank.length ? item.bankCents : item.expectedCents;
  const fee = item.payouts.reduce((sum, payout) => sum + (payout.feeCents ?? 0), 0);
  const journal: JournalLine[] = [];
  function add(account: string, cents: number) {
    if (cents) journal.push({
      account, side: cents > 0 ? "Debit" : "Credit", amountCents: Math.abs(cents),
    });
  }

  let explanation = review(item, settlement);
  add("Bank", settlement);
  if (!hasLedger) {
    add(settlement < 0 ? "Unclassified payments" : "Unidentified receipts", -settlement);
  } else {
    const account = item.expectedCents < 0 ? "Accounts payable" : "Accounts receivable";
    if (fee) {
      explanation += ` The processor fee of ${amount(fee)} reduces the gross payout of ${amount(item.expectedCents + fee)} to ${amount(item.expectedCents)}.`;
      add("Processing fees", fee);
    }
    add(item.payouts.length ? "Processor clearing" : account, -(item.expectedCents + fee));
    if (settlement !== item.expectedCents) {
      const gap = Math.abs(settlement) - Math.abs(item.expectedCents);
      explanation += ` The bank amount is ${amount(gap)} ${gap > 0 ? "more" : "less"} than expected. Investigate the difference before clearing it.`;
      add("Difference pending review", item.expectedCents - settlement);
    }
  }
  journal.sort((a, b) => Number(a.side === "Credit") - Number(b.side === "Credit"));
  return { source: "offline", explanation, journal };
}

function prompt(item: Match, model: string): string {
  // Project only categorical facts. Do not forward amounts, identifiers, dates,
  // descriptions, names, notes, the matching reason or other imported strings.
  const facts = {
    kind: item.kind,
    direction: (item.bankCents || item.expectedCents) < 0 ? "outflow" : "inflow",
    bank: Boolean(item.bank.length),
    invoices: Boolean(item.invoices.length),
    payouts: Boolean(item.payouts.length),
    processingFee: item.payouts.some(row => row.feeCents),
    amountsDiffer: item.differenceCents !== 0,
  };
  return JSON.stringify({
    model, temperature: 0, max_tokens: 120, stream: false,
    messages: [
      { role: "system", content: "Explain one possible cause of this reconciliation result and one document to check. Use two short plain English sentences. Never invent details or give posting instructions." },
      { role: "user", content: JSON.stringify(facts) },
    ],
  });
}

async function readReply(response: http.IncomingMessage): Promise<string> {
  if (response.statusCode !== 200) {
    response.destroy();
    throw new Error("AI unavailable");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > 16_384) throw new Error("AI response too large");
    chunks.push(chunk);
  }
  const json = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  const choices = JSON.parse(json)?.choices;
  const text = Array.isArray(choices) && choices[0]?.message?.content;
  // Validate the normalized display value too. Full-width brackets and other
  // compatibility characters can turn into markup during redaction.
  const normalized = typeof text === "string" ? text.normalize("NFKC") : "";
  if (!normalized.trim() || normalized.length > 800 ||
      /[<>\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/u.test(normalized)) {
    throw new Error("Invalid AI response");
  }
  return redactPII(normalized.trim());
}

function requestTip(url: URL, body: string): Promise<string> {
  const transport = url.protocol === "https:" ? https : http;
  // Direct transport avoids redirects and environment-configured proxy agents.
  return new Promise((resolve, reject) => {
    const request = transport.request(url, {
      // A single address family keeps Node from trying additional DNS answers.
      method: "POST", agent: false, lookup: publicLookup, family: url.hostname === "[::1]" ? 6 : 4,
      signal: AbortSignal.timeout(5000),
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, response => resolve(readReply(response)));
    request.on("error", reject);
    request.end(body);
  });
}

/** A model can add context but can never change a journal line, match or decision. */
export async function explain(item: Match, env = process.env): Promise<Explanation> {
  const result = offlineExplanation(item);
  const localOnly = env.LOCAL_AI_ONLY !== "false";
  const url = aiEndpoint(env.SWITCHYARD_AI_BASE_URL, localOnly);
  if (!url) return result;
  // A local inference server can also expose hosted model IDs. Restrict the
  // default to local model names and tags, with no URL or provider namespace.
  const model = env.SWITCHYARD_AI_MODEL || "llama3.2";
  if (localOnly && (!/^[a-z0-9][a-z0-9_.-]*(?::[a-z0-9_.-]+)?$/i.test(model) || /cloud/i.test(model))) {
    return result;
  }
  try {
    const tip = await requestTip(url, prompt(item, model));
    return { ...result, source: "ai", explanation: `${result.explanation} AI suggestion — ${tip}` };
  } catch {
    return result;
  }
}
